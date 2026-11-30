const {spawn} = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const readline = require('readline');

const kDefaultPort = 8553;
const kSaveFileName = 'saved_data.txt';
const kHistoryFileName = 'history_data.json';
const kDefaultDriverExe = './driver.bin';
const kDefaultSoundExe = './sound.bin';

// Calibration offset added to sound.bin's dBFS readings to estimate dB(A) SPL.
// Update this constant after calibrating on the target machine/webcam.
const kSoundOffsetDb = 80;

// Keep fine-grained (2-second) data for the most recent 2 hours:
// 2 hours * 3600 s/hr / 2 s = 3600 data points.
const kDataCapacity = 3600;
const kHistorySaveIntervalMs = 60 * 60 * 1000;  // 1 hour
const kHistoryRetentionDays = 32;
const kMetrics = ['C', 'H', 'T', 'Sq', 'Sx'];

// How to deploy:
// Rebuild with `make`. Requires libpulse-dev / libpulse-simple for sound.cc.
// Run `./sound.bin --debug` along a trusted decibel level reference:
//  - if loud noises are causing Peak clipping, reduce volume.
//  - check LAeq and update kSoundOffsetDb accordingly.
// Start `node node.js`.

function round2(v) {
  return v === null || v === undefined || Number.isNaN(v)
      ? null
      : Math.round(v * 100) / 100;
}

function atomicWriteFileSync(filePath, content) {
  let tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, filePath);
}

function formatLocalDay(date) {
  let y = date.getFullYear();
  let m = String(date.getMonth() + 1).padStart(2, '0');
  let d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function floorToLocalHour(ms) {
  let d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

function makeBucketKey(day, hour) {
  return `${day}T${String(hour).padStart(2, '0')}`;
}

// Compact DataPoint: instances serialize directly via JSON.stringify.
// Fields:
//   d  - timestamp (ms since epoch)
//   C  - CO2 (ppm)
//   H  - humidity (%)
//   T  - temperature (°C)
//   Sq - sound LAeq (dBFS / dB(A))
//   Sx - sound LAFmax (dBFS / dB(A))
class DataPoint {
  constructor(d, C, H, T, Sq, Sx) {
    this.d = d;
    this.C = C;
    this.H = H;
    this.T = T;
    this.Sq = Sq;
    this.Sx = Sx;
  }

  static fromObject(obj) {
    if (!obj || typeof obj.d !== 'number') return null;
    return new DataPoint(
        obj.d,
        obj.C ?? null,
        obj.H ?? null,
        obj.T ?? null,
        obj.Sq ?? null,
        obj.Sx ?? null);
  }
}

class Data {
  constructor(filename) {
    this.buffer = new Array(kDataCapacity);
    this.cursor = 0;
    this.size = 0;
    this.capacity = kDataCapacity;
    this.min_time = 0;
    this.max_time = 0;
    if (fs.existsSync(filename)) {
      try {
        let raw = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (Array.isArray(raw)) {
          let skipped = 0;
          let migrated = 0;
          let legacy = {C: null, H: null, T: null};
          for (let item of raw) {
            let dp = DataPoint.fromObject(item);
            if (dp !== null) {
              this.addDataPoint(dp);
              continue;
            }
            if (item && typeof item.m === 'string' &&
                typeof item.t === 'number' && typeof item.v === 'number') {
              if (item.m === 'C') {
                legacy.C = item.v;
              } else if (item.m === 'H') {
                legacy.H = round2(item.v);
              } else if (item.m === 'T') {
                legacy.T = round2(item.v);
                this.addDataPoint(new DataPoint(
                    item.t, legacy.C, legacy.H, legacy.T, null, null));
                migrated++;
              } else {
                skipped++;
              }
              continue;
            }
            skipped++;
          }
          if (migrated > 0) {
            console.log(`Migrated ${migrated} legacy data points from ${filename}`);
          }
          if (skipped > 0) {
            console.log(`Skipped ${skipped} invalid entries in ${filename}`);
          }
        }
      } catch (err) {
        console.error(`Failed to load ${filename}:`, err.message);
      }
    }
  }

  getAll() {
    let data = [];
    let index = this.size < this.capacity ? 0 : this.cursor;
    for (let i = 0; i < this.size; i++) {
      data.push(this.buffer[index]);
      index++;
      if (index === this.capacity) index = 0;
    }
    return data;
  }

  toSaveFileContents() {
    return JSON.stringify(this.getAll());
  }

  addDataPoint(dp) {
    if (this.size > 0 && dp.d <= this.max_time) {
      // Guard against minor clock adjustments (e.g. NTP).
      dp.d = this.max_time + 1;
    }
    let next_pos = this.cursor + 1;
    if (next_pos === this.capacity) next_pos = 0;
    this.max_time = dp.d;
    if (this.size === this.capacity) {
      this.min_time = this.buffer[next_pos].d;
    } else {
      if (this.size === 0) this.min_time = dp.d;
      this.size++;
    }
    this.buffer[this.cursor] = dp;
    this.cursor = next_pos;
  }

  getItemsSince(since) {
    if (this.size === 0) return null;
    if (Number.isNaN(since) || since < this.min_time) return this.getAll();
    if (since >= this.max_time) return null;
    let dist_from_min = Math.abs(since - this.min_time);
    let dist_from_max = Math.abs(since - this.max_time);
    let index;
    let end = this.size < this.capacity ? this.size : this.cursor;
    if (dist_from_min < dist_from_max) {
      index = this.size < this.capacity ? 0 : this.cursor;
      while (this.buffer[index].d <= since) {
        index++;
        if (index === this.capacity) index = 0;
      }
    } else {
      index = this.size < this.capacity ? this.size : this.cursor;
      while (true) {
        let next = index - 1;
        if (next < 0) next = this.capacity - 1;
        if (this.buffer[next].d <= since) break;
        index = next;
      }
    }
    let data = [];
    while (index !== end) {
      data.push(this.buffer[index]);
      index++;
      if (index === this.capacity) index = 0;
    }
    return data;
  }
}

// Stores hourly min/max/sum/count per metric for the past ~32 days.
// Supports:
//   - Rolling past 24h (rounded down to the hour)
//   - Rolling past 7d and 30d (rounded down to local midnight)
//   - Wall-clock hourly averages (0..23) over the past 5 working days (Mon-Fri)
class History {
  constructor(filename) {
    this.filename = filename;
    // Map from "YYYY-MM-DDTHH" -> { day, hour, ts, m: { C: {min,max,sum,n}, ... } }
    this.buckets = new Map();
    this.version = 1;
    this.last_hour_key = null;
    this.load();
  }

  load() {
    if (!fs.existsSync(this.filename)) return;
    try {
      let parsed = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
      if (parsed && Array.isArray(parsed.buckets)) {
        for (let b of parsed.buckets) {
          if (!b || typeof b.day !== 'string' || typeof b.hour !== 'number') {
            continue;
          }
          this.buckets.set(makeBucketKey(b.day, b.hour), b);
        }
      }
      this.prune(Date.now());
      console.log(`Loaded ${this.buckets.size} hourly history buckets from ${this.filename}`);
    } catch (err) {
      console.error(`Failed to load history from ${this.filename}:`, err.message);
    }
  }

  save() {
    this.prune(Date.now());
    let payload = {
      version: 1,
      buckets: Array.from(this.buckets.values()),
    };
    atomicWriteFileSync(this.filename, JSON.stringify(payload));
  }

  prune(nowMs) {
    let cutoff = new Date(nowMs);
    cutoff.setHours(0, 0, 0, 0);
    cutoff.setDate(cutoff.getDate() - kHistoryRetentionDays);
    let cutoffDay = formatLocalDay(cutoff);
    for (let [key, bucket] of this.buckets) {
      if (bucket.day < cutoffDay) {
        this.buckets.delete(key);
      }
    }
  }

  record(dp) {
    let date = new Date(dp.d);
    let day = formatLocalDay(date);
    let hour = date.getHours();
    let key = makeBucketKey(day, hour);
    let bucket = this.buckets.get(key);
    let bumped = false;

    if (!bucket) {
      bucket = {
        day,
        hour,
        ts: floorToLocalHour(dp.d),
        m: {},
      };
      this.buckets.set(key, bucket);
      this.prune(dp.d);
      bumped = true;
    }

    if (this.last_hour_key !== key) {
      this.last_hour_key = key;
      bumped = true;
    }

    for (let metric of kMetrics) {
      let val = dp[metric];
      if (val === null || val === undefined || Number.isNaN(val)) continue;
      let acc = bucket.m[metric];
      if (!acc) {
        bucket.m[metric] = {min: val, max: val, sum: val, n: 1};
        bumped = true;
      } else {
        if (val < acc.min) {
          acc.min = val;
          bumped = true;
        }
        if (val > acc.max) {
          acc.max = val;
          bumped = true;
        }
        acc.sum += val;
        acc.n += 1;
      }
    }

    if (bumped) {
      this.version++;
    }
  }

  aggregateRange(predicate) {
    let accs = {};
    for (let metric of kMetrics) {
      accs[metric] = {min: Infinity, max: -Infinity, sum: 0, n: 0};
    }
    for (let bucket of this.buckets.values()) {
      if (!predicate(bucket)) continue;
      for (let metric of kMetrics) {
        let b = bucket.m[metric];
        if (!b || b.n === 0) continue;
        let a = accs[metric];
        if (b.min < a.min) a.min = b.min;
        if (b.max > a.max) a.max = b.max;
        a.sum += b.sum;
        a.n += b.n;
      }
    }
    let result = {};
    for (let metric of kMetrics) {
      let a = accs[metric];
      result[metric] = a.n > 0
          ? {min: round2(a.min), max: round2(a.max), avg: round2(a.sum / a.n)}
          : null;
    }
    return result;
  }

  // Returns the past 5 working days (Mon-Fri) strictly before `nowMs`'s day,
  // giving one each of Mon, Tue, Wed, Thu, Fri.
  getPastFiveWorkingDays(nowMs) {
    let d = new Date(nowMs);
    d.setHours(12, 0, 0, 0);  // Noon avoids DST midnight quirks.
    let days = [];
    while (days.length < 5) {
      d.setDate(d.getDate() - 1);
      let dow = d.getDay();  // 0 = Sun, 6 = Sat
      if (dow >= 1 && dow <= 5) {
        days.push(formatLocalDay(d));
      }
    }
    return days;
  }

  getWeekdayHourlyAverages(nowMs) {
    let workdays = this.getPastFiveWorkingDays(nowMs);
    let hourly = new Array(24);
    for (let hour = 0; hour < 24; hour++) {
      let entry = {};
      for (let metric of kMetrics) {
        let sum = 0;
        let n = 0;
        for (let day of workdays) {
          let bucket = this.buckets.get(makeBucketKey(day, hour));
          if (!bucket) continue;
          let b = bucket.m[metric];
          if (!b || b.n === 0) continue;
          sum += b.sum;
          n += b.n;
        }
        entry[metric] = n > 0 ? round2(sum / n) : null;
      }
      hourly[hour] = entry;
    }
    return {days: workdays, hourly};
  }

  getSummary(nowMs = Date.now()) {
    let cutoff24h = floorToLocalHour(nowMs) - 24 * 60 * 60 * 1000;

    let d7 = new Date(nowMs);
    d7.setHours(12, 0, 0, 0);
    d7.setDate(d7.getDate() - 7);
    let cutoff7d = formatLocalDay(d7);

    let d30 = new Date(nowMs);
    d30.setHours(12, 0, 0, 0);
    d30.setDate(d30.getDate() - 30);
    let cutoff30d = formatLocalDay(d30);

    let wd = this.getWeekdayHourlyAverages(nowMs);

    return {
      version: this.version,
      stats: {
        h24: this.aggregateRange(b => b.ts >= cutoff24h),
        d7: this.aggregateRange(b => b.day >= cutoff7d),
        d30: this.aggregateRange(b => b.day >= cutoff30d),
      },
      weekdayDays: wd.days,
      weekdayHourly: wd.hourly,
    };
  }
}

class PendingRequest {
  constructor(res, since) {
    this.res = res;
    this.since = since;
  }
}

class PendingRequests {
  static kTimeout = 60 * 1000;
  constructor() {
    this.pending_requests = [];
    this.timeout = null;
    this.serve_wrapper = () => this.Serve();
  }
  Add(res, since) {
    this.pending_requests.push(new PendingRequest(res, since));
    if (this.timeout === null) {
      this.timeout = setTimeout(this.serve_wrapper, PendingRequests.kTimeout);
    }
  }
  Serve() {
    for (let pr of this.pending_requests) {
      pr.res.writeHead(200, {'Content-Type': 'application/json'});
      pr.res.write(JSON.stringify({status: 'retry'}));
      pr.res.end();
    }
    this.pending_requests = [];
    this.timeout = null;
  }
  Notify(g_data, historyVersion) {
    for (let pr of this.pending_requests) {
      let data = g_data.getItemsSince(pr.since);
      if (data === null) {
        console.log('no data for pending request? bug!');
        data = [];
      }
      pr.res.writeHead(200, {'Content-Type': 'application/json'});
      pr.res.write(JSON.stringify({data, hv: historyVersion}));
      pr.res.end();
    }
    this.clearTimeout();
    this.pending_requests = [];
  }
  Shutdown() {
    for (let pr of this.pending_requests) {
      pr.res.writeHead(200, {'Content-Type': 'application/json'});
      pr.res.write(JSON.stringify({status: 'shutdown'}));
      pr.res.end();
    }
    this.pending_requests = [];
    this.clearTimeout();
  }
  clearTimeout() {
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = null;
  }
}

function parseCliArgs(argv) {
  let opts = {
    port: kDefaultPort,
    driverExe: kDefaultDriverExe,
    driverArgs: [],
    soundExe: kDefaultSoundExe,
    soundArgs: [],
    dataDir: '.',
  };
  for (let i = 2; i < argv.length; i++) {
    let arg = argv[i];
    if (arg === '--port' && i + 1 < argv.length) {
      opts.port = Number(argv[++i]);
    } else if (arg === '--driver' && i + 1 < argv.length) {
      let parts = argv[++i].split(' ');
      opts.driverExe = parts[0];
      opts.driverArgs = parts.slice(1);
    } else if (arg === '--sound' && i + 1 < argv.length) {
      let parts = argv[++i].split(' ');
      opts.soundExe = parts[0];
      opts.soundArgs = parts.slice(1);
    } else if (arg === '--data-dir' && i + 1 < argv.length) {
      opts.dataDir = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
          'Usage: node node.js [options]\n' +
          '  --port <num>      HTTP port (default: 8553)\n' +
          '  --driver <cmd>    Driver command (default: ./driver.bin)\n' +
          '  --sound <cmd>     Sound meter command (default: ./sound.bin)\n' +
          '  --data-dir <dir>  Directory for saved_data.txt and history_data.json');
      process.exit(0);
    }
  }
  return opts;
}

function spawnLineProcess(exe, args, onLine) {
  let child = spawn(exe, args);
  let rl = readline.createInterface({input: child.stdout});
  rl.on('line', onLine);
  child.stderr.on('data', data => {
    process.stderr.write(data);
  });
  child.on('error', err => {
    console.error(`Failed to start ${exe}:`, err.message);
  });
  child.on('close', (code, signal) => {
    console.log(`${exe} closed with signal ${signal}, code ${code}`);
  });
  return child;
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv);
  const saveFilePath = path.join(opts.dataDir, kSaveFileName);
  const historyFilePath = path.join(opts.dataDir, kHistoryFileName);

  const g_data = new Data(saveFilePath);
  const g_history = new History(historyFilePath);
  const g_pending_requests = new PendingRequests();

  const latest = {C: null, H: null, T: null, Sq: null, Sx: null};

  const driver = spawnLineProcess(opts.driverExe, opts.driverArgs, line => {
    let words = line.trim().split(/\s+/);
    if (words.length < 2) return;
    let metric = words[0];
    let raw = Number(words[1]);
    if (Number.isNaN(raw)) return;
    if (metric === 'C') {
      latest.C = raw;
    } else if (metric === 'H') {
      latest.H = round2(raw / 100);
    } else if (metric === 'T') {
      latest.T = round2(raw / 16 - 273.15);
      // Incoming "T" acts as our 2-second clock.
      let dp = new DataPoint(
          Date.now(), latest.C, latest.H, latest.T, latest.Sq, latest.Sx);
      g_data.addDataPoint(dp);
      g_history.record(dp);
      g_pending_requests.Notify(g_data, g_history.version);
    }
  });

  const sound = spawnLineProcess(opts.soundExe, opts.soundArgs, line => {
    let words = line.trim().split(/\s+/);
    if (words.length < 3 || words[0] !== 'S') return;
    let sq = Number(words[1]);
    let sx = Number(words[2]);
    if (Number.isNaN(sq) || Number.isNaN(sx)) return;
    latest.Sq = round2(sq + kSoundOffsetDb);
    latest.Sx = round2(sx + kSoundOffsetDb);
  });

  const historySaveTimer = setInterval(() => {
    try {
      g_history.save();
    } catch (err) {
      console.error('Periodic history save failed:', err);
    }
  }, kHistorySaveIntervalMs);

  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      let req_url = req.url;
      if (req_url === '/') req_url = '/index.html';
      let mimetype = null;
      if (req_url === '/index.html') {
        mimetype = 'text/html; charset=utf-8';
      } else if (req_url === '/index.js') {
        mimetype = 'text/javascript';
      }
      if (mimetype) {
        let filePath = '.' + req_url;
        fs.readFile(filePath, 'utf8', (err, data) => {
          if (err) {
            console.error(err);
            res.writeHead(404);
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', mimetype);
          res.write(data);
          res.end();
        });
        return;
      }
      let parsedUrl = new URL(req_url, 'http://localhost');
      if (parsedUrl.pathname === '/get') {
        let sinceParam = parsedUrl.searchParams.get('since');
        let since = sinceParam === null ? NaN : Number(sinceParam);
        let data = g_data.getItemsSince(since);
        if (data === null) {
          g_pending_requests.Add(res, since);
          return;
        }
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.write(JSON.stringify({data, hv: g_history.version}));
        res.end();
        return;
      }
      if (parsedUrl.pathname === '/history') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.write(JSON.stringify(g_history.getSummary()));
        res.end();
        return;
      }
      // Everything else is 404.
      res.statusCode = 404;
      res.end();
    } else {
      res.statusCode = 404;
      res.write('unsupported');
      res.end();
    }
  });

  let shuttingDown = false;
  function Shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('Shutting down...');
    clearInterval(historySaveTimer);
    driver.kill();
    sound.kill();
    g_pending_requests.Shutdown();
    try {
      atomicWriteFileSync(saveFilePath, g_data.toSaveFileContents());
      g_history.save();
      console.log('Data and history written to disk.');
    } catch (err) {
      console.error(err);
    }
    server.close(() => {
      console.log('Server stopped.');
      process.exit();
    });
    // Fallback: kill the process if the server fails to stop quickly.
    setTimeout(() => { process.exit(); }, 3000);
  }

  process.on('SIGTERM', () => { Shutdown(); });
  process.on('SIGINT', () => { Shutdown(); });

  server.listen(opts.port, () => {
    console.log(`Server running on port ${opts.port}`);
  });
}

module.exports = {DataPoint, Data, History, PendingRequests};

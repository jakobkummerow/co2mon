const kTimeWindowMs = 2 * 60 * 60 * 1000;  // 2 hours
const kTimelineCapacity = 3600;            // 2 hours at 2-second intervals
const kHistoryRefreshMs = 5 * 60 * 1000;   // 5 minutes fallback refresh

class Timeline {
  constructor(capacity) {
    if (capacity <= 0) throw new Error("Capacity <= 0 does not make sense");
    this.capacity = capacity;
    this.time = new Array(capacity);
    this.value = new Array(capacity);
    this.size = 0;
    this.cursor = 0;
    this.min_time = Infinity;
    this.max_time = -Infinity;
    this.min_value = Infinity;
    this.max_value = -Infinity;
  }

  firstIndex() {
    return (this.cursor - this.size + this.capacity) % this.capacity;
  }

  addPoint(time, value) {
    if (value === null || value === undefined || Number.isNaN(value)) return;
    if (this.size > 0 && time < this.max_time) {
      return;
    }
    let recalibrate = false;
    let next_pos = (this.cursor + 1) % this.capacity;
    this.max_time = time;
    if (this.size === this.capacity) {
      let current = this.value[this.cursor];
      if (current === this.min_value || current === this.max_value) {
        recalibrate = true;
      }
      this.min_time = this.time[next_pos];
    } else {
      if (this.size === 0) this.min_time = time;
      this.size++;
    }
    this.time[this.cursor] = time;
    this.value[this.cursor] = value;
    this.cursor = next_pos;
    if (recalibrate) {
      this.Recalibrate();
    } else {
      if (value > this.max_value) this.max_value = value;
      if (value < this.min_value) this.min_value = value;
    }
  }

  // Drops points older than `cutoff_time` from the head of the ring buffer.
  pruneOlderThan(cutoff_time) {
    if (this.size === 0) return false;
    let dropped = false;
    let recalibrate = false;
    while (this.size > 0) {
      let head = this.firstIndex();
      if (this.time[head] >= cutoff_time) break;
      let val = this.value[head];
      if (val === this.min_value || val === this.max_value) {
        recalibrate = true;
      }
      this.size--;
      dropped = true;
    }
    if (this.size === 0) {
      this.min_time = Infinity;
      this.max_time = -Infinity;
      this.min_value = Infinity;
      this.max_value = -Infinity;
    } else if (dropped) {
      this.min_time = this.time[this.firstIndex()];
      if (recalibrate) this.Recalibrate();
    }
    return dropped;
  }

  Recalibrate() {
    if (this.size === 0) {
      this.min_value = Infinity;
      this.max_value = -Infinity;
      return;
    }
    let idx = this.firstIndex();
    let min_value = this.value[idx];
    let max_value = min_value;
    for (let i = 1; i < this.size; i++) {
      idx = (idx + 1) % this.capacity;
      let value = this.value[idx];
      if (value < min_value) min_value = value;
      if (value > max_value) max_value = value;
    }
    this.max_value = max_value;
    this.min_value = min_value;
  }

  // Binary search for the entry closest in timestamp to `target_time`.
  IndexNearestTime(target_time) {
    if (this.size === 0) return -1;
    let head = this.firstIndex();
    let lo = 0;
    let hi = this.size - 1;
    while (lo < hi) {
      let mid = (lo + hi) >> 1;
      let idx = (head + mid) % this.capacity;
      if (this.time[idx] < target_time) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    let idx_hi = (head + lo) % this.capacity;
    if (lo === 0) return idx_hi;
    let idx_lo = (head + lo - 1) % this.capacity;
    let d_lo = Math.abs(this.time[idx_lo] - target_time);
    let d_hi = Math.abs(this.time[idx_hi] - target_time);
    return d_lo <= d_hi ? idx_lo : idx_hi;
  }
}

function DynamicMin(value, factor) {
  let m = factor * Math.floor(value / factor);
  if (m === value) return m - factor;
  return m;
}

function DynamicMax(value, factor) {
  let m = factor * Math.ceil(value / factor);
  if (m === value) return m + factor;
  return m;
}

class TemperatureConfig {
  MetricKey() { return "T"; }
  SecondaryKey() { return null; }
  Label() { return "Temperature"; }
  Format(v, fractional=1) { return `${v.toFixed(fractional)}\u00b0C`; }
  FormatTable(v) { return v.toFixed(1); }
  DefaultMin() { return 22; }
  DefaultMax() { return 25; }
  DynamicMin(value) { return DynamicMin(value, 1); }
  DynamicMax(value) { return DynamicMax(value, 1); }

  MakeGradient(plot) {
    let grad_min = plot.ToRelativeValue(18);
    let grad_max = plot.ToRelativeValue(30);
    if (!Number.isFinite(grad_min)) grad_min = -10000;
    if (!Number.isFinite(grad_max)) grad_max = 10000;
    const grad = plot.ctx.createLinearGradient(0, grad_min, 0, grad_max);
    grad.addColorStop(0, "#0000D0");
    grad.addColorStop(0.5, "#00D000");
    grad.addColorStop(0.66, "#ffe000");
    grad.addColorStop(1, "#D00000");
    return grad;
  }
}

class HumidityConfig {
  MetricKey() { return "H"; }
  SecondaryKey() { return null; }
  Label() { return "Humidity"; }
  Format(v, fractional=1) { return `${v.toFixed(fractional)}%`; }
  FormatTable(v) { return v.toFixed(1); }
  DefaultMin() { return 40; }
  DefaultMax() { return 60; }
  DynamicMin(value) { return DynamicMin(value, 5); }
  DynamicMax(value) { return DynamicMax(value, 5); }

  MakeGradient(plot) {
    let grad_min = plot.ToRelativeValue(0);
    let grad_max = plot.ToRelativeValue(100);
    if (!Number.isFinite(grad_min)) grad_min = -10000;
    if (!Number.isFinite(grad_max)) grad_max = 10000;
    const grad = plot.ctx.createLinearGradient(0, grad_min, 0, grad_max);
    grad.addColorStop(0.2, "#D00000");
    grad.addColorStop(0.3, "#ffe000");
    grad.addColorStop(0.4, "#00D000");
    grad.addColorStop(0.6, "#00D000");
    grad.addColorStop(0.7, "#ffe000");
    grad.addColorStop(0.8, "#D00000");
    return grad;
  }
}

class Co2Config {
  MetricKey() { return "C"; }
  SecondaryKey() { return null; }
  Label() { return "CO\u2082"; }
  Format(v) { return `${v.toFixed(0)} ppm`; }
  FormatTable(v) { return v.toFixed(0); }
  DefaultMin() { return 500; }
  DefaultMax() { return 700; }
  DynamicMin(value) { return DynamicMin(value, 50); }
  DynamicMax(value) { return DynamicMax(value, 50); }

  MakeGradient(plot) {
    let grad_min = plot.ToRelativeValue(400);
    let grad_max = plot.ToRelativeValue(2000);
    if (!Number.isFinite(grad_min)) grad_min = -10000;
    if (!Number.isFinite(grad_max)) grad_max = 10000;
    const grad = plot.ctx.createLinearGradient(0, grad_min, 0, grad_max);
    grad.addColorStop(0, "#00D000");
    grad.addColorStop(0.375, "#ffe000");
    grad.addColorStop(1, "#D00000");
    return grad;
  }
}

// Office acoustics thresholds (ISO 3382-3 / ASR A3.7):
//   40 dB(A): quiet office (green)
//   55 dB(A): suboptimal/noisy office, upper limit for focused work (yellow)
//   70 dB(A): unacceptably loud for an office environment (red)
class SoundConfig {
  MetricKey() { return "Sq"; }
  SecondaryKey() { return "Sx"; }
  Label() { return "Noise"; }
  Format(v, fractional=1) { return `${v.toFixed(fractional)} dB`; }
  FormatTable(v) { return v.toFixed(1); }
  DefaultMin() { return 30; }
  DefaultMax() { return 60; }
  DynamicMin(value) { return DynamicMin(value, 10); }
  DynamicMax(value) { return DynamicMax(value, 10); }

  MakeGradient(plot) {
    let grad_min = plot.ToRelativeValue(40);
    let grad_max = plot.ToRelativeValue(70);
    if (!Number.isFinite(grad_min)) grad_min = -10000;
    if (!Number.isFinite(grad_max)) grad_max = 10000;
    const grad = plot.ctx.createLinearGradient(0, grad_min, 0, grad_max);
    grad.addColorStop(0, "#00D000");
    grad.addColorStop(0.5, "#ffe000");
    grad.addColorStop(1, "#D00000");
    return grad;
  }
}

class StatsTable {
  constructor(tableId, config) {
    this.table = document.getElementById(tableId);
    this.config = config;
    this.cells = {};
    this.build();
  }

  build() {
    this.table.innerHTML = "";
    let thead = document.createElement("thead");
    let hrow = document.createElement("tr");
    for (let text of ["", "min", "max", "avg"]) {
      let th = document.createElement("th");
      th.textContent = text;
      hrow.appendChild(th);
    }
    thead.appendChild(hrow);
    this.table.appendChild(thead);

    let tbody = document.createElement("tbody");
    for (let [key, label] of [["h24", "24h"], ["d7", "7d"], ["d30", "30d"]]) {
      let tr = document.createElement("tr");
      let tdLabel = document.createElement("td");
      tdLabel.textContent = label;
      tr.appendChild(tdLabel);
      this.cells[key] = {};
      for (let stat of ["min", "max", "avg"]) {
        let td = document.createElement("td");
        td.textContent = "\u2014";
        tr.appendChild(td);
        this.cells[key][stat] = td;
      }
      tbody.appendChild(tr);
    }
    this.table.appendChild(tbody);
  }

  update(stats) {
    if (!stats) return;
    let metric = this.config.MetricKey();
    for (let key of ["h24", "d7", "d30"]) {
      let entry = stats[key] ? stats[key][metric] : null;
      for (let stat of ["min", "max", "avg"]) {
        let td = this.cells[key][stat];
        if (entry && entry[stat] !== null && entry[stat] !== undefined) {
          td.textContent = this.config.FormatTable(entry[stat]);
        } else {
          td.textContent = "\u2014";
        }
      }
    }
  }
}

class Plot {
  constructor(canvasId, statsTable, width, height, config) {
    this.canvas = document.getElementById(canvasId);
    this.config = config;
    this.stats_table = statsTable;
    this.changed = true;
    this.error_text = null;
    this.mouse_x = -1;
    this.mouse_y = -1;
    this.timeformat =
        new Intl.DateTimeFormat(navigator.language, {timeStyle: "medium"});
    this.scale_max = config.DefaultMax();
    this.scale_min = config.DefaultMin();
    this.scale_range = this.scale_max - this.scale_min;

    this.x_max_time = Date.now();
    this.x_min_time = this.x_max_time - kTimeWindowMs;

    this.width = width;
    this.height = height;
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.min_draw_x = 64;
    this.max_draw_x = this.width - 10;
    this.max_draw_y = 12;
    this.min_draw_y = this.height - 12;
    this.draw_height = this.min_draw_y - this.max_draw_y;
    this.draw_width = this.max_draw_x - this.min_draw_x;

    this.canvas.onmousemove = (event) => {
      let x = event.offsetX;
      let y = event.offsetY;
      if (x >= 0 && x < this.width && x !== this.mouse_x) {
        this.changed = true;
        this.mouse_x = x;
      }
      if (y >= 0 && y < this.height && y !== this.mouse_y) {
        this.changed = true;
        this.mouse_y = y;
      }
    };
    this.canvas.onmouseleave = (_) => {
      this.mouse_x = this.mouse_y = -1;
      this.changed = true;
    };

    this.ctx = this.canvas.getContext("2d");
    this.ctx.lineJoin = "round";

    this.data = new Timeline(kTimelineCapacity);
    this.secondary_data = config.SecondaryKey()
        ? new Timeline(kTimelineCapacity)
        : null;
    this.weekday_hourly = null;

    this.update();
  }

  setTimeRange(max_time) {
    this.x_max_time = max_time;
    this.x_min_time = max_time - kTimeWindowMs;
    this.data.pruneOlderThan(this.x_min_time);
    if (this.secondary_data) {
      this.secondary_data.pruneOlderThan(this.x_min_time);
    }
    this.changed = true;
  }

  addPoint(time, primary_value, secondary_value=null) {
    this.data.addPoint(time, primary_value);
    if (this.secondary_data && secondary_value !== null) {
      this.secondary_data.addPoint(time, secondary_value);
    }
    this.changed = true;
  }

  setHistory(history) {
    if (!history) return;
    this.stats_table.update(history.stats);
    this.weekday_hourly = history.weekdayHourly || null;
    this.changed = true;
  }

  // Returns anchor points [{t, v}] at hh:30 covering [x_min_time, x_max_time],
  // including the nearest anchors just outside the left and right edges.
  getHourlyAverageAnchors(metricKey) {
    if (!this.weekday_hourly || this.weekday_hourly.length !== 24) return [];
    let d = new Date(this.x_min_time);
    d.setMinutes(30, 0, 0);
    if (d.getTime() > this.x_min_time) {
      d.setHours(d.getHours() - 1);
    }
    let anchors = [];
    while (true) {
      let t = d.getTime();
      let h = d.getHours();
      let entry = this.weekday_hourly[h];
      let v = entry ? entry[metricKey] : null;
      if (v !== null && v !== undefined && !Number.isNaN(v)) {
        anchors.push({t, v});
      }
      if (t >= this.x_max_time) break;
      d.setHours(d.getHours() + 1);
    }
    return anchors;
  }

  computeScale(avg_anchors, secondary_avg_anchors) {
    let min_v = Infinity;
    let max_v = -Infinity;
    if (this.data.size > 0) {
      min_v = Math.min(min_v, this.data.min_value);
      max_v = Math.max(max_v, this.data.max_value);
    }
    if (this.secondary_data && this.secondary_data.size > 0) {
      min_v = Math.min(min_v, this.secondary_data.min_value);
      max_v = Math.max(max_v, this.secondary_data.max_value);
    }
    for (let pt of avg_anchors) {
      min_v = Math.min(min_v, pt.v);
      max_v = Math.max(max_v, pt.v);
    }
    for (let pt of secondary_avg_anchors) {
      min_v = Math.min(min_v, pt.v);
      max_v = Math.max(max_v, pt.v);
    }
    if (!Number.isFinite(min_v) || !Number.isFinite(max_v)) {
      this.scale_min = this.config.DefaultMin();
      this.scale_max = this.config.DefaultMax();
    } else {
      this.scale_min = this.config.DynamicMin(min_v);
      this.scale_max = this.config.DynamicMax(max_v);
    }
    this.scale_range = this.scale_max - this.scale_min;
  }

  update() {
    if (!this.changed) return;
    this.ctx.fillStyle = "white";
    this.ctx.fillRect(0, 0, this.width, this.height);

    let avg_anchors = this.getHourlyAverageAnchors(this.config.MetricKey());
    let secondary_avg_anchors = this.config.SecondaryKey()
        ? this.getHourlyAverageAnchors(this.config.SecondaryKey())
        : [];
    this.computeScale(avg_anchors, secondary_avg_anchors);

    this.DrawScale();
    this.DrawHourlyAverage(secondary_avg_anchors, "rgba(30, 136, 229, 0.22)", 1.5, [4, 4]);
    this.DrawHourlyAverage(avg_anchors, "rgba(30, 136, 229, 0.38)", 2, []);
    if (this.secondary_data) {
      this.DrawTimeline(this.secondary_data, 1.5, 0.55);
    }
    this.DrawTimeline(this.data, 3, 1.0);
    this.DrawMouse();
    if (this.error_text) {
      this.DrawError(this.error_text);
    }
    this.changed = false;
  }

  DrawScale() {
    this.ctx.fillStyle = "black";
    this.ctx.font = "11pt Arial";
    this.ctx.textBaseline = "middle";
    this.ctx.textAlign = "left";
    let max_label = this.config.Format(this.scale_max, 0);
    let min_label = this.config.Format(this.scale_min, 0);
    this.ctx.fillText(max_label, 4, this.max_draw_y);
    this.ctx.fillText(min_label, 4, this.min_draw_y);
    this.ctx.strokeStyle = "#888";
    this.ctx.lineWidth = 1;
    this.ctx.beginPath();
    this.ctx.moveTo(this.min_draw_x, this.max_draw_y);
    this.ctx.lineTo(this.max_draw_x, this.max_draw_y);
    this.ctx.stroke();
    this.ctx.beginPath();
    this.ctx.moveTo(this.min_draw_x, this.min_draw_y);
    this.ctx.lineTo(this.max_draw_x, this.min_draw_y);
    this.ctx.stroke();

    this.ctx.save();
    this.ctx.rotate(-Math.PI / 2);
    this.ctx.textAlign = "center";
    this.ctx.fillText(this.config.Label(), -this.height / 2, this.min_draw_x / 3);
    this.ctx.restore();
  }

  DrawHourlyAverage(anchors, color, lineWidth, dash) {
    if (anchors.length < 2) return;
    this.ctx.save();
    this.ctx.beginPath();
    this.ctx.rect(this.min_draw_x, 0, this.draw_width, this.height);
    this.ctx.clip();

    this.ctx.strokeStyle = color;
    this.ctx.lineWidth = lineWidth;
    this.ctx.setLineDash(dash);
    this.ctx.beginPath();
    this.ctx.moveTo(
        this.ToRelativeTime(anchors[0].t),
        this.ToRelativeValue(anchors[0].v));
    for (let i = 1; i < anchors.length; i++) {
      this.ctx.lineTo(
          this.ToRelativeTime(anchors[i].t),
          this.ToRelativeValue(anchors[i].v));
    }
    this.ctx.stroke();
    this.ctx.restore();
  }

  DrawTimeline(timeline, lineWidth, alpha) {
    if (timeline.size === 0) return;
    this.ctx.save();
    this.ctx.beginPath();
    this.ctx.rect(this.min_draw_x, 0, this.draw_width, this.height);
    this.ctx.clip();

    this.ctx.strokeStyle = this.config.MakeGradient(this);
    this.ctx.lineWidth = lineWidth;
    this.ctx.globalAlpha = alpha;

    this.ctx.beginPath();
    let index = timeline.firstIndex();
    let t = timeline.time[index];
    let v = timeline.value[index];
    this.ctx.moveTo(this.ToRelativeTime(t), this.ToRelativeValue(v));
    for (let i = 1; i < timeline.size; i++) {
      index = (index + 1) % timeline.capacity;
      t = timeline.time[index];
      v = timeline.value[index];
      this.ctx.lineTo(this.ToRelativeTime(t), this.ToRelativeValue(v));
    }
    this.ctx.stroke();
    this.ctx.restore();
  }

  DrawMouse() {
    if (this.mouse_x < this.min_draw_x || this.mouse_x > this.max_draw_x ||
        this.mouse_y < 0) return;
    // Vertical line at cursor position.
    this.ctx.strokeStyle = "#888";
    this.ctx.lineWidth = 1;
    this.ctx.beginPath();
    this.ctx.moveTo(this.mouse_x, 0);
    this.ctx.lineTo(this.mouse_x, this.height);
    this.ctx.stroke();

    // Tooltip for nearest data point.
    let index = this.IndexFromCoordinates(this.mouse_x);
    if (index === -1) return;
    let t = this.data.time[index];
    let v = this.data.value[index];
    let draw_x = this.ToRelativeTime(t);
    let draw_y = this.ToRelativeValue(v);
    let draw_dot_x = draw_x;
    let draw_dot_y = draw_y;

    let formatted = this.config.Format(v);
    let sec_dot_y = null;
    if (this.secondary_data && this.secondary_data.size > 0) {
      let sec_idx = this.secondary_data.IndexNearestTime(t);
      if (sec_idx !== -1 &&
          Math.abs(this.secondary_data.time[sec_idx] - t) <= 5000) {
        let sv = this.secondary_data.value[sec_idx];
        sec_dot_y = this.ToRelativeValue(sv);
        formatted = `${v.toFixed(1)} / ${this.config.Format(sv)}`;
      }
    }

    this.ctx.font = "11pt Arial";
    this.ctx.textAlign = "left";
    this.ctx.textBaseline = "middle";
    let text = `${this.timeformat.format(new Date(t))}: ${formatted}`;
    const width = this.ctx.measureText(text).width + 10;
    const kHeight = 20;
    if (draw_x + width > this.max_draw_x) draw_x -= width;
    if (draw_x < this.min_draw_x) draw_x = this.min_draw_x;
    if (draw_y + kHeight > this.height) draw_y -= kHeight;
    if (draw_y < 0) draw_y = 0;

    this.ctx.fillStyle = "#ffffd0";
    this.ctx.fillRect(draw_x, draw_y, width, kHeight);
    this.ctx.strokeStyle = "#888";
    this.ctx.strokeRect(draw_x, draw_y, width, kHeight);
    this.ctx.fillStyle = "black";
    this.ctx.fillText(text, draw_x + 5, draw_y + kHeight / 2 + 1, width);

    this.ctx.beginPath();
    this.ctx.arc(draw_dot_x, draw_dot_y, 4, 0, Math.PI * 2);
    this.ctx.fill();
    if (sec_dot_y !== null) {
      this.ctx.beginPath();
      this.ctx.arc(draw_dot_x, sec_dot_y, 3, 0, Math.PI * 2);
      this.ctx.fill();
    }
  }

  setError(text) {
    this.error_text = text;
    this.changed = true;
  }

  DrawError(text) {
    this.ctx.fillStyle = "#bbb";
    this.ctx.font = "24pt Arial";
    this.ctx.textBaseline = "middle";
    this.ctx.textAlign = "center";
    let middle_x = (this.min_draw_x + this.width) / 2;
    let middle_y = (this.min_draw_y + this.max_draw_y) / 2;
    this.ctx.fillText(text, middle_x, middle_y);
  }

  ToRelativeTime(t) {
    return this.min_draw_x +
        ((t - this.x_min_time) / kTimeWindowMs) * this.draw_width;
  }

  ToRelativeValue(v) {
    return this.max_draw_y +
        (this.scale_max - v) / this.scale_range * this.draw_height;
  }

  TimeFromCoordinates(x) {
    return this.x_min_time +
        ((x - this.min_draw_x) / this.draw_width) * kTimeWindowMs;
  }

  IndexFromCoordinates(x) {
    return this.data.IndexNearestTime(this.TimeFromCoordinates(x));
  }
}

var g_plot_temp;
var g_plot_humid;
var g_plot_co2;
var g_plot_sound;
var g_plots = [];
var g_ui;

function update() {
  for (let plot of g_plots) {
    plot.update();
  }
  window.requestAnimationFrame(update);
}

class UI {
  constructor() {
    this.last_event = 0;
    this.history_version = 0;
    this.history_inflight = false;
  }

  GetData() {
    fetch("get?since=" + this.last_event).then((response) => {
      if (!response.ok) {
        g_plot_temp.setError("Network response was not ok");
        throw new Error("Network response was not ok");
      }
      return response.json();
    }).then((response) => {
      this.processResponse(response);
    }, (error) => {
      console.error("GET error: " + error);
    });
  }

  GetHistory() {
    if (this.history_inflight) return;
    this.history_inflight = true;
    fetch("history").then((response) => {
      if (!response.ok) throw new Error("History response was not ok");
      return response.json();
    }).then((history) => {
      this.history_inflight = false;
      if (typeof history.version === "number") {
        this.history_version = history.version;
      }
      for (let plot of g_plots) {
        plot.setHistory(history);
      }
    }, (error) => {
      this.history_inflight = false;
      console.error("History GET error: " + error);
    });
  }

  processResponse(payload) {
    if (payload.status) {
      if (payload.status === "shutdown") {
        g_plot_temp.setError("Server shutting down, please reload");
        return;  // Don't schedule a new request.
      }
    }
    if (payload.data && payload.data.length > 0) {
      let max_time = this.last_event;
      for (let dp of payload.data) {
        if (typeof dp.d !== "number") continue;
        if (dp.d > max_time) max_time = dp.d;
        g_plot_temp.addPoint(dp.d, dp.T);
        g_plot_humid.addPoint(dp.d, dp.H);
        g_plot_co2.addPoint(dp.d, dp.C);
        g_plot_sound.addPoint(dp.d, dp.Sq, dp.Sx);
      }
      if (max_time > this.last_event) {
        this.last_event = max_time;
        for (let plot of g_plots) {
          plot.setTimeRange(max_time);
        }
      }
    }
    if (typeof payload.hv === "number" && payload.hv !== this.history_version) {
      this.GetHistory();
    }
    setTimeout(() => { this.GetData(); }, 0);
  }
}

function start() {
  const configs = [
    ["temp_canvas", "temp_stats", new TemperatureConfig()],
    ["hum_canvas", "hum_stats", new HumidityConfig()],
    ["co2_canvas", "co2_stats", new Co2Config()],
    ["sound_canvas", "sound_stats", new SoundConfig()],
  ];

  // Build stats tables first so the CSS grid sizes the left column before
  // we measure the remaining width for the canvases.
  let tables = configs.map(([_, statsId, cfg]) => new StatsTable(statsId, cfg));
  // Measure available width and height from the first plot cell in the CSS grid.
  let plot_cell = document.querySelector(".plot-cell");
  let rect = plot_cell.getBoundingClientRect();
  let plot_width = Math.max(200, Math.floor(rect.width));
  let plot_height = Math.max(80, Math.floor(rect.height));

  g_plot_temp = new Plot(configs[0][0], tables[0], plot_width, plot_height, configs[0][2]);
  g_plot_humid = new Plot(configs[1][0], tables[1], plot_width, plot_height, configs[1][2]);
  g_plot_co2 = new Plot(configs[2][0], tables[2], plot_width, plot_height, configs[2][2]);
  g_plot_sound = new Plot(configs[3][0], tables[3], plot_width, plot_height, configs[3][2]);
  g_plots = [g_plot_temp, g_plot_humid, g_plot_co2, g_plot_sound];

  g_ui = new UI();
  g_ui.GetHistory();
  g_ui.GetData();
  setInterval(() => { g_ui.GetHistory(); }, kHistoryRefreshMs);
  window.requestAnimationFrame(update);
}

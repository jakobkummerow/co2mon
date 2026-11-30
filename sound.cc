#include <pulse/error.h>
#include <pulse/pulseaudio.h>
#include <pulse/simple.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace {

constexpr uint32_t kSampleRate = 48000;
constexpr size_t kChunkFrames = kSampleRate / 50;  // 20 ms chunks
constexpr size_t kWarmupChunks = 5;                // 100 ms warmup
constexpr double kPowerFloor = 1e-12;              // -120 dBFS floor
constexpr int kMinRetrySec = 1;
constexpr int kMaxRetrySec = 10;

// IEC 61672-1 exponential time-weighting constants at 48 kHz:
// alpha = exp(-1 / (fs * tau))
// Fast: tau = 125 ms, Slow: tau = 1000 ms
const double kAlphaFast = std::exp(-1.0 / (kSampleRate * 0.125));
const double kAlphaSlow = std::exp(-1.0 / (kSampleRate * 1.000));

volatile sig_atomic_t g_stop = 0;

void SignalHandler(int /*sig*/) { g_stop = 1; }

void InterruptibleSleepSec(int seconds) {
  struct timespec req{};
  req.tv_sec = seconds;
  req.tv_nsec = 0;
  // Without SA_RESTART, SIGINT/SIGTERM interrupts nanosleep immediately.
  nanosleep(&req, nullptr);
}

double PowerToDb(double power) {
  return 10.0 * std::log10(std::max(power, kPowerFloor));
}

// Transposed Direct Form II biquad filter (numerically stable in double).
class BiquadFilter {
 public:
  constexpr BiquadFilter(double b0, double b1, double b2, double a1, double a2)
      : b0_(b0), b1_(b1), b2_(b2), a1_(a1), a2_(a2) {}

  double Process(double x) {
    double y = b0_ * x + s1_;
    s1_ = b1_ * x - a1_ * y + s2_;
    s2_ = b2_ * x - a2_ * y;
    return y;
  }

  void Reset() {
    s1_ = 0.0;
    s2_ = 0.0;
  }

 private:
  double b0_, b1_, b2_, a1_, a2_;
  double s1_ = 0.0;
  double s2_ = 0.0;
};

// IEC 61672 Class 1 A-weighting filter for fs = 48000 Hz.
// Coefficients from Jens Hee (https://jenshee.dk/signalprocessing/aweighting.pdf).
// Matches IEC 61672-1 within +-0.19 dB from 20 Hz to 20 kHz and removes DC.
class AWeightingFilter {
 public:
  double Process(double x) {
    return stage3_.Process(stage2_.Process(stage1_.Process(x)));
  }

  void Reset() {
    stage1_.Reset();
    stage2_.Reset();
    stage3_.Reset();
  }

 private:
  BiquadFilter stage1_{0.96525096525, -1.34730163086, 0.38205066561,
                       -1.34730722798, 0.34905752979};
  BiquadFilter stage2_{0.94696969696, -1.89393939393, 0.94696969696,
                       -1.89387049481, 0.89515976917};
  BiquadFilter stage3_{0.64666542810, -0.38362237137, -0.26304305672,
                       -1.34730722798, 0.34905752979};
};

struct MeterReading {
  double lzeq_db;
  double laeq_db;
  double lafmax_db;
  double las_db;
  double peak_db;
};

class DecibelMeter {
 public:
  explicit DecibelMeter(uint8_t channels) : filters_(channels) {}

  // Processes `num_frames` interleaved float samples.
  // If `accumulate` is false (warmup), filter states advance without updating
  // the current window's statistics.
  void ProcessFrames(const float* samples, size_t num_frames, bool accumulate) {
    const size_t channels = filters_.size();
    for (size_t i = 0; i < num_frames; ++i) {
      double z_sq = 0.0;
      double a_sq = 0.0;
      for (size_t c = 0; c < channels; ++c) {
        double x = static_cast<double>(samples[i * channels + c]);
        double a = filters_[c].Process(x);
        if (accumulate) {
          double abs_x = std::abs(x);
          if (abs_x > peak_) peak_ = abs_x;
          z_sq += x * x;
          a_sq += a * a;
        }
      }
      if (accumulate) {
        z_sq /= static_cast<double>(channels);
        a_sq /= static_cast<double>(channels);
        z_sum_sq_ += z_sq;
        a_sum_sq_ += a_sq;
        fast_sq_ = kAlphaFast * fast_sq_ + (1.0 - kAlphaFast) * a_sq;
        slow_sq_ = kAlphaSlow * slow_sq_ + (1.0 - kAlphaSlow) * a_sq;
        if (fast_sq_ > max_fast_sq_) max_fast_sq_ = fast_sq_;
        ++frames_in_window_;
      }
    }
  }

  size_t frames_in_window() const { return frames_in_window_; }

  MeterReading FinishWindow(double offset_db) {
    double n = static_cast<double>(std::max<size_t>(frames_in_window_, 1));
    MeterReading r{
        PowerToDb(z_sum_sq_ / n) + offset_db,
        PowerToDb(a_sum_sq_ / n) + offset_db,
        PowerToDb(max_fast_sq_) + offset_db,
        PowerToDb(slow_sq_) + offset_db,
        PowerToDb(peak_ * peak_) + offset_db,
    };
    z_sum_sq_ = 0.0;
    a_sum_sq_ = 0.0;
    max_fast_sq_ = 0.0;
    peak_ = 0.0;
    frames_in_window_ = 0;
    return r;
  }

 private:
  std::vector<AWeightingFilter> filters_;
  double z_sum_sq_ = 0.0;
  double a_sum_sq_ = 0.0;
  double fast_sq_ = 0.0;
  double slow_sq_ = 0.0;
  double max_fast_sq_ = 0.0;
  double peak_ = 0.0;
  size_t frames_in_window_ = 0;
};

struct SourceInfo {
  std::string name;
  std::string description;
  uint8_t channels = 1;
  uint32_t rate = kSampleRate;
  double volume_pct = 0.0;
  bool mute = false;
  bool is_monitor = false;
};

struct DiscoveryState {
  std::vector<SourceInfo> sources;
  std::string default_source;
  bool sources_done = false;
  bool server_done = false;
  bool ready = false;
  bool failed = false;
};

void ContextStateCb(pa_context* ctx, void* userdata) {
  auto* st = static_cast<DiscoveryState*>(userdata);
  switch (pa_context_get_state(ctx)) {
    case PA_CONTEXT_READY:
      st->ready = true;
      break;
    case PA_CONTEXT_FAILED:
    case PA_CONTEXT_TERMINATED:
      st->failed = true;
      break;
    default:
      break;
  }
}

void ServerInfoCb(pa_context* /*ctx*/, const pa_server_info* info,
                  void* userdata) {
  auto* st = static_cast<DiscoveryState*>(userdata);
  if (info && info->default_source_name) {
    st->default_source = info->default_source_name;
  }
  st->server_done = true;
}

void SourceInfoCb(pa_context* /*ctx*/, const pa_source_info* info, int eol,
                  void* userdata) {
  auto* st = static_cast<DiscoveryState*>(userdata);
  if (eol != 0) {
    st->sources_done = true;
    return;
  }
  if (!info) return;
  SourceInfo s;
  s.name = info->name ? info->name : "";
  s.description = info->description ? info->description : "";
  s.channels = info->sample_spec.channels;
  s.rate = info->sample_spec.rate;
  s.volume_pct = 100.0 * static_cast<double>(pa_cvolume_avg(&info->volume)) /
                 static_cast<double>(PA_VOLUME_NORM);
  s.mute = info->mute != 0;
  s.is_monitor = info->monitor_of_sink != PA_INVALID_INDEX;
  st->sources.push_back(std::move(s));
}

bool DiscoverSources(DiscoveryState* out) {
  pa_mainloop* ml = pa_mainloop_new();
  if (!ml) {
    fprintf(stderr, "Failed to create PulseAudio mainloop\n");
    return false;
  }
  pa_mainloop_api* api = pa_mainloop_get_api(ml);
  pa_context* ctx = pa_context_new(api, "sound-meter");
  if (!ctx) {
    fprintf(stderr, "Failed to create PulseAudio context\n");
    pa_mainloop_free(ml);
    return false;
  }

  pa_context_set_state_callback(ctx, ContextStateCb, out);
  if (pa_context_connect(ctx, nullptr, PA_CONTEXT_NOFLAGS, nullptr) < 0) {
    fprintf(stderr, "Failed to connect to PulseAudio/PipeWire: %s\n",
            pa_strerror(pa_context_errno(ctx)));
    pa_context_set_state_callback(ctx, nullptr, nullptr);
    pa_context_unref(ctx);
    pa_mainloop_free(ml);
    return false;
  }

  while (!out->ready && !out->failed && !g_stop) {
    if (pa_mainloop_iterate(ml, 1, nullptr) < 0) {
      out->failed = true;
      break;
    }
  }

  if (out->ready && !g_stop) {
    pa_operation* op_srv = pa_context_get_server_info(ctx, ServerInfoCb, out);
    pa_operation* op_src =
        pa_context_get_source_info_list(ctx, SourceInfoCb, out);
    while ((!out->server_done || !out->sources_done) && !out->failed &&
           !g_stop) {
      if (pa_mainloop_iterate(ml, 1, nullptr) < 0) {
        out->failed = true;
        break;
      }
    }
    if (op_srv) pa_operation_unref(op_srv);
    if (op_src) pa_operation_unref(op_src);
  } else if (!g_stop) {
    fprintf(stderr, "PulseAudio/PipeWire connection failed: %s\n",
            pa_strerror(pa_context_errno(ctx)));
  }

  bool ok = out->ready && !out->failed && out->server_done && out->sources_done;
  if (!ok && out->ready && !g_stop) {
    fprintf(stderr, "Failed while querying PulseAudio/PipeWire sources: %s\n",
            pa_strerror(pa_context_errno(ctx)));
  }

  pa_context_set_state_callback(ctx, nullptr, nullptr);
  pa_context_disconnect(ctx);
  pa_context_unref(ctx);
  pa_mainloop_free(ml);
  return ok;
}

bool ContainsCaseInsensitive(const std::string& haystack,
                             const std::string& needle) {
  if (needle.empty()) return true;
  auto it = std::search(
      haystack.begin(), haystack.end(), needle.begin(), needle.end(),
      [](char a, char b) {
        return std::tolower(static_cast<unsigned char>(a)) ==
               std::tolower(static_cast<unsigned char>(b));
      });
  return it != haystack.end();
}

const SourceInfo* FindSource(const DiscoveryState& state,
                             const std::string& query, bool allow_monitor) {
  if (query.empty() || query == "default") {
    for (const auto& s : state.sources) {
      if (s.name == state.default_source) return &s;
    }
    return nullptr;
  }
  for (const auto& s : state.sources) {
    if (!allow_monitor && s.is_monitor) continue;
    if (ContainsCaseInsensitive(s.description, query) ||
        ContainsCaseInsensitive(s.name, query)) {
      return &s;
    }
  }
  return nullptr;
}

void PrintSources(const DiscoveryState& state, FILE* out) {
  fprintf(out, "Available capture sources (PipeWire / PulseAudio):\n");
  for (const auto& s : state.sources) {
    if (s.is_monitor) continue;
    bool is_def = (s.name == state.default_source);
    fprintf(out, "  %s %s\n", is_def ? "*" : " ", s.description.c_str());
    fprintf(out, "      name: %s\n", s.name.c_str());
    fprintf(out, "      format: %u Hz, %u ch | volume: %.0f%%%s\n", s.rate,
            s.channels, s.volume_pct, s.mute ? " (MUTED)" : "");
  }
}

int RunSelfTest() {
  constexpr double kPi = 3.14159265358979323846;
  const double test_freqs[] = {20.0, 100.0, 1000.0, 4000.0, 10000.0, 20000.0};
  const double expected_iec[] = {-50.39, -19.15, 0.00, 0.96, -2.49, -9.35};

  printf("Self-test: A-weighting frequency response (48 kHz, 0 dBFS sine):\n");
  bool ok = true;
  for (size_t idx = 0; idx < sizeof(test_freqs) / sizeof(test_freqs[0]);
       ++idx) {
    double f = test_freqs[idx];
    DecibelMeter meter(1);
    std::vector<float> buf(kSampleRate);  // 1 second
    for (size_t i = 0; i < buf.size(); ++i) {
      // Amplitude sqrt(2) * 0.5 -> RMS = 0.5 -> -6.02 dBFS, avoids clipping.
      buf[i] = static_cast<float>(0.5 * std::sqrt(2.0) *
                                  std::sin(2.0 * kPi * f * i / kSampleRate));
    }
    // 0.5s warmup, 0.5s measurement
    meter.ProcessFrames(buf.data(), kSampleRate / 2, false);
    meter.ProcessFrames(buf.data() + kSampleRate / 2, kSampleRate / 2, true);
    MeterReading r = meter.FinishWindow(0.0);
    double gain = r.laeq_db - r.lzeq_db;
    double err = gain - expected_iec[idx];
    if (std::abs(err) > 0.3) ok = false;
    printf("  %7.1f Hz: LZeq=%6.2f  LAeq=%6.2f  gain=%+6.2f dB "
           "(IEC=%+6.2f, err=%+.2f)\n",
           f, r.lzeq_db, r.laeq_db, gain, expected_iec[idx], err);
  }

  // Test burst: 100 ms of 1 kHz tone inside a 2 s window.
  // LAeq over 2s should be ~13.0 dB below tone level (10*log10(0.1/2.0)).
  // LAFmax (125 ms tau) should reach 1 - exp(-0.1/0.125) = 55.1% power -> -2.59 dB.
  {
    DecibelMeter meter(1);
    std::vector<float> buf(kSampleRate * 2, 0.0f);
    size_t burst_start = kSampleRate / 2;
    size_t burst_len = kSampleRate / 10;  // 100 ms
    for (size_t i = 0; i < burst_len; ++i) {
      buf[burst_start + i] = static_cast<float>(
          0.5 * std::sqrt(2.0) *
          std::sin(2.0 * kPi * 1000.0 * i / kSampleRate));
    }
    meter.ProcessFrames(buf.data(), buf.size(), true);
    MeterReading r = meter.FinishWindow(0.0);
    double tone_db = -6.0206;
    double expected_laeq = tone_db + 10.0 * std::log10(0.1 / 2.0);
    double expected_lafmax =
        tone_db + 10.0 * std::log10(1.0 - std::exp(-0.1 / 0.125));
    printf("Self-test: 100 ms 1 kHz burst in 2 s window:\n");
    printf("  LAeq=%6.2f (expected %6.2f)  LAFmax=%6.2f (expected %6.2f)  "
           "LAS=%6.2f\n",
           r.laeq_db, expected_laeq, r.lafmax_db, expected_lafmax, r.las_db);
    if (std::abs(r.laeq_db - expected_laeq) > 0.2 ||
        std::abs(r.lafmax_db - expected_lafmax) > 0.2) {
      ok = false;
    }
  }

  printf("Self-test %s.\n", ok ? "PASSED" : "FAILED");
  return ok ? 0 : 1;
}

void PrintUsage(const char* prog) {
  fprintf(stderr,
          "Usage: %s [options]\n"
          "Prints 'S <LAeq> <LAFmax>' to stdout every interval (default 2s).\n"
          "Options:\n"
          "  -l, --list            List available PulseAudio/PipeWire capture "
          "sources\n"
          "  -d, --device <substr> Select source matching substring (default: "
          "system default)\n"
          "  -i, --interval <sec>  Reporting interval in seconds (default: "
          "2.0)\n"
          "  -o, --offset <dB>     Calibration offset added to dBFS (default: "
          "0.0)\n"
          "      --debug           Print full multi-metric table (LZeq, LAeq, "
          "LAFmax, LAS, Peak)\n"
          "      --self-test       Run DSP filter & time-weighting self-test\n"
          "  -h, --help            Show this help\n",
          prog);
}

struct Options {
  bool list_only = false;
  bool self_test = false;
  bool debug = false;
  std::string device_query;
  double interval_sec = 2.0;
  double offset_db = 0.0;
};

// Runs one capture session until g_stop is set or an error occurs.
// Returns true if we successfully read audio at least once (so caller resets
// retry backoff).
bool RunCaptureSession(const Options& opts, size_t* total_windows) {
  DiscoveryState discovery;
  if (!DiscoverSources(&discovery)) {
    return false;
  }

  const SourceInfo* chosen = nullptr;
  if (!opts.device_query.empty()) {
    chosen = FindSource(discovery, opts.device_query, /*allow_monitor=*/false);
    if (!chosen) {
      chosen = FindSource(discovery, opts.device_query, /*allow_monitor=*/true);
    }
    if (!chosen) {
      fprintf(stderr, "No capture source matching '%s'.\n",
              opts.device_query.c_str());
      return false;
    }
  } else {
    chosen = FindSource(discovery, "default", /*allow_monitor=*/false);
  }

  const char* source_name = chosen ? chosen->name.c_str() : nullptr;
  uint8_t channels = chosen ? std::clamp<uint8_t>(chosen->channels, 1, 8) : 1;

  if (chosen) {
    fprintf(stderr,
            "Source: %s\n"
            "  name: %s\n"
            "  capture: %u Hz, %u ch | source volume: %.0f%%%s | offset: "
            "%+.1f dB\n",
            chosen->description.c_str(), chosen->name.c_str(), kSampleRate,
            channels, chosen->volume_pct, chosen->mute ? " (MUTED)" : "",
            opts.offset_db);
  } else {
    fprintf(stderr, "Source: system default (%u Hz, %u ch) | offset: %+.1f dB\n",
            kSampleRate, channels, opts.offset_db);
  }

  pa_sample_spec ss{};
  ss.format = PA_SAMPLE_FLOAT32LE;
  ss.rate = kSampleRate;
  ss.channels = channels;

  pa_buffer_attr attr{};
  attr.maxlength = static_cast<uint32_t>(-1);
  attr.tlength = static_cast<uint32_t>(-1);
  attr.prebuf = static_cast<uint32_t>(-1);
  attr.minreq = static_cast<uint32_t>(-1);
  attr.fragsize = static_cast<uint32_t>(kChunkFrames * channels * sizeof(float));

  int pa_err = 0;
  pa_simple* stream =
      pa_simple_new(nullptr, "sound-meter", PA_STREAM_RECORD, source_name,
                    "decibel-meter", &ss, nullptr, &attr, &pa_err);
  if (!stream) {
    fprintf(stderr, "Failed to open capture stream: %s\n",
            pa_strerror(pa_err));
    return false;
  }

  const size_t window_frames =
      static_cast<size_t>(std::llround(opts.interval_sec * kSampleRate));
  std::vector<float> buf(kChunkFrames * channels);
  DecibelMeter meter(channels);
  bool had_data = false;

  // Warmup: let USB mic DC pop and A-weighting filter state settle.
  for (size_t i = 0; i < kWarmupChunks && !g_stop; ++i) {
    if (pa_simple_read(stream, buf.data(), buf.size() * sizeof(float),
                       &pa_err) < 0) {
      if (!g_stop) {
        fprintf(stderr, "Audio read failed during warmup: %s\n",
                pa_strerror(pa_err));
      }
      pa_simple_free(stream);
      return had_data;
    }
    had_data = true;
    meter.ProcessFrames(buf.data(), kChunkFrames, /*accumulate=*/false);
  }

  if (opts.debug && !g_stop) {
    const char* unit = (opts.offset_db == 0.0) ? "dBFS" : "dB";
    printf("%7s  %8s  %8s  %8s  %8s  %8s  (%s)\n", "time(s)", "LZeq", "LAeq",
           "LAFmax", "LAS", "Peak", unit);
    fflush(stdout);
  }

  while (!g_stop) {
    if (pa_simple_read(stream, buf.data(), buf.size() * sizeof(float),
                       &pa_err) < 0) {
      if (!g_stop) {
        fprintf(stderr, "Audio read failed: %s\n", pa_strerror(pa_err));
      }
      break;
    }
    had_data = true;

    size_t offset = 0;
    while (offset < kChunkFrames) {
      size_t remaining_in_window = window_frames - meter.frames_in_window();
      size_t step = std::min(kChunkFrames - offset, remaining_in_window);
      meter.ProcessFrames(buf.data() + offset * channels, step,
                          /*accumulate=*/true);
      offset += step;

      if (meter.frames_in_window() >= window_frames) {
        ++(*total_windows);
        MeterReading r = meter.FinishWindow(opts.offset_db);
        if (opts.debug) {
          printf("%7.1f  %8.2f  %8.2f  %8.2f  %8.2f  %8.2f\n",
                 (*total_windows) * opts.interval_sec, r.lzeq_db, r.laeq_db,
                 r.lafmax_db, r.las_db, r.peak_db);
        } else {
          printf("S %.2f %.2f\n", r.laeq_db, r.lafmax_db);
        }
        fflush(stdout);
      }
    }
  }

  pa_simple_free(stream);
  return had_data;
}

}  // namespace

int main(int argc, char* argv[]) {
  Options opts;

  for (int i = 1; i < argc; ++i) {
    std::string arg = argv[i];
    if (arg == "-l" || arg == "--list") {
      opts.list_only = true;
    } else if (arg == "--self-test") {
      opts.self_test = true;
    } else if (arg == "--debug") {
      opts.debug = true;
    } else if ((arg == "-d" || arg == "--device") && i + 1 < argc) {
      opts.device_query = argv[++i];
    } else if ((arg == "-i" || arg == "--interval") && i + 1 < argc) {
      opts.interval_sec = std::atof(argv[++i]);
      if (opts.interval_sec <= 0.05) {
        fprintf(stderr, "Interval must be > 0.05 s\n");
        return 1;
      }
    } else if ((arg == "-o" || arg == "--offset") && i + 1 < argc) {
      opts.offset_db = std::atof(argv[++i]);
    } else if (arg == "-h" || arg == "--help") {
      PrintUsage(argv[0]);
      return 0;
    } else {
      fprintf(stderr, "Unknown option: %s\n", arg.c_str());
      PrintUsage(argv[0]);
      return 1;
    }
  }

  if (opts.self_test) {
    return RunSelfTest();
  }

  struct sigaction sa{};
  sa.sa_handler = SignalHandler;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGINT, &sa, nullptr);
  sigaction(SIGTERM, &sa, nullptr);

  if (opts.list_only) {
    DiscoveryState discovery;
    if (!DiscoverSources(&discovery)) {
      return 1;
    }
    PrintSources(discovery, stdout);
    return 0;
  }

  size_t total_windows = 0;
  int retry_sec = kMinRetrySec;
  while (!g_stop) {
    bool had_data = RunCaptureSession(opts, &total_windows);
    if (g_stop) break;
    if (had_data) {
      retry_sec = kMinRetrySec;
    }
    fprintf(stderr, "Retrying in %d s...\n", retry_sec);
    InterruptibleSleepSec(retry_sec);
    retry_sec = std::min(retry_sec * 2, kMaxRetrySec);
  }

  return 0;
}

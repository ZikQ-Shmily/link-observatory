package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"link-observatory/internal/protocol"
)

func TestIPerfStreamsProgressBeforeFinalResult(t *testing.T) {
	iperf := filepath.Join(t.TempDir(), "iperf3")
	script := `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '%s\n' '--json-stream output in line-delimited JSON format'
  exit 0
fi
for arg in "$@"; do
  if [ "$arg" = "--json-stream" ]; then stream=1; fi
done
if [ "$stream" != "1" ]; then exit 2; fi
printf '%s\n' '{"event":"start","data":{}}' \
  '{"event":"interval","data":{"sum":{"end":1.002,"bits_per_second":19450000}}}' \
  '{"event":"interval","data":{"sum":{"end":1.503,"bits_per_second":20100000}}}'
for i in 1 2 3 4 5 6 7 8 9 10; do
  if [ -f "$0.interval" ]; then break; fi
  sleep 0.1
done
if [ ! -f "$0.interval" ]; then exit 2; fi
printf '%s\n' '{"event":"end","data":{"sum_received":{"bits_per_second":18000000,"jitter_ms":0.3,"lost_percent":7}}}'
`
	if err := os.WriteFile(iperf, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	var samples []protocol.SpeedProgress
	collect := func(sample protocol.SpeedProgress) {
		samples = append(samples, sample)
		if len(samples) == 2 {
			if err := os.WriteFile(iperf+".interval", nil, 0600); err != nil {
				t.Error(err)
			}
		}
	}
	job := protocol.SpeedJob{
		Address: "127.0.0.1", Port: 5201,
		Options: protocol.SpeedOptions{Protocol: "udp", Direction: "reverse", Seconds: 5, UDPMbps: 20},
	}
	results, err := measureIPerf(t.Context(), iperf, job, collect)
	want := protocol.SpeedResult{Direction: "reverse", BitsPerSecond: 18000000, JitterMS: 0.3, LostPercent: 7}
	if err != nil || !slices.Equal(results, []protocol.SpeedResult{want}) {
		t.Fatalf("unexpected final result: %+v, %v", results, err)
	}
	wantSamples := []protocol.SpeedProgress{
		{Direction: "reverse", BitsPerSecond: 19450000, ElapsedSeconds: 1.002},
		{Direction: "reverse", BitsPerSecond: 20100000, ElapsedSeconds: 1.503},
	}
	if !slices.Equal(samples, wantSamples) {
		t.Fatalf("lost live samples: got %+v, want %+v", samples, wantSamples)
	}
}

func TestLegacyIPerfStreamsAggregateAndReportsUDPReceiver(t *testing.T) {
	iperf := filepath.Join(t.TempDir(), "iperf3")
	script := `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '%s\n' '--forceflush force flushing output at every interval'
  exit 0
fi
case " $* " in
  *" -J "*|*" --json-stream "*) exit 2 ;;
  *" -f k --forceflush "*) ;;
  *) exit 2 ;;
esac
printf '%s\n' '[  5]   0.00-1.00 sec  1.13 MBytes  9450 Kbits/sec  0.01 ms  0/100 (0%)'
printf '%s\n' '[SUM]   0.00-1.00 sec  2.32 MBytes  19450 Kbits/sec  0.01 ms  0/200 (0%)'
for i in 1 2 3 4 5 6 7 8 9 10; do
  if [ -f "$0.interval" ]; then break; fi
  sleep 0.1
done
if [ ! -f "$0.interval" ]; then exit 2; fi
printf '%s\n' '[SUM]   0.00-5.00 sec  12.0 MBytes  20100 Kbits/sec  0.00 ms  0/1000 (0%) sender' \
  '[SUM]   0.00-5.00 sec  10.7 MBytes  18000 Kbits/sec  0.30 ms  70/1000 (7%) receiver'
`
	if err := os.WriteFile(iperf, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	var samples []protocol.SpeedProgress
	job := protocol.SpeedJob{
		Address: "127.0.0.1", Port: 5201,
		Options: protocol.SpeedOptions{Protocol: "udp", Direction: "reverse", Seconds: 5, UDPMbps: 20, Streams: 2},
	}
	results, err := measureIPerf(t.Context(), iperf, job, func(sample protocol.SpeedProgress) {
		samples = append(samples, sample)
		if err := os.WriteFile(iperf+".interval", nil, 0600); err != nil {
			t.Error(err)
		}
	})
	want := protocol.SpeedResult{Direction: "reverse", BitsPerSecond: 18000000, JitterMS: 0.3, LostPercent: 7}
	if err != nil || !slices.Equal(results, []protocol.SpeedResult{want}) {
		t.Fatalf("unexpected legacy final result: %+v, %v", results, err)
	}
	wantSample := protocol.SpeedProgress{Direction: "reverse", BitsPerSecond: 19450000, ElapsedSeconds: 1}
	if !slices.Equal(samples, []protocol.SpeedProgress{wantSample}) {
		t.Fatalf("expected only aggregate intervals: %+v", samples)
	}
}

func TestIPerfStreamSeparatesStartupAndActiveErrors(t *testing.T) {
	for _, test := range []struct {
		name, prefix string
		retry        bool
	}{
		{"before start", "", true},
		{"after start", `'{"event":"start","data":{}}'`, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			iperf := filepath.Join(t.TempDir(), "iperf3")
			script := "#!/bin/sh\nprintf '%s\\n' " + test.prefix +
				` '{"event":"error","data":"the server is busy running a test. try again later"}' '{"event":"end","data":{}}'
exit 1
`
			if err := os.WriteFile(iperf, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			_, err := runIPerfClient(t.Context(), iperf, "reverse", false, nil, 0, func(protocol.SpeedProgress) {})
			var startup *iperfStartupError
			if err == nil || errors.As(err, &startup) != test.retry {
				t.Fatalf("unexpected startup classification: %T %v", err, err)
			}
		})
	}
}

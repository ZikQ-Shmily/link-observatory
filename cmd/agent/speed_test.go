package main

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"

	"link-observatory/internal/protocol"
)

func TestMeasureIPerfRetainsCompletedDirections(t *testing.T) {
	for _, test := range []struct {
		fail, complete, label string
	}{
		{"forward", "reverse", "探针 → 服务器未完成"},
		{"reverse", "forward", "服务器 → 探针未完成"},
	} {
		t.Run(test.fail, func(t *testing.T) {
			iperf := filepath.Join(t.TempDir(), "iperf3")
			script := `#!/bin/sh
direction=forward
for arg in "$@"; do
  if [ "$arg" = "-R" ]; then direction=reverse; fi
done
if [ "$direction" = "` + test.fail + `" ]; then
  printf '%s\n' '{"error":"unable to receive control message: Connection reset by peer"}'
  exit 1
fi
printf '%s\n' '{"end":{"sum_received":{"bits_per_second":1000000}}}'
`
			if err := os.WriteFile(iperf, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			results, err := measureIPerf(t.Context(), iperf, protocol.SpeedJob{
				Address: "127.0.0.1", Port: 5201,
				Options: protocol.SpeedOptions{Protocol: "tcp", Direction: "both", Seconds: 5},
			}, nil)
			if err == nil || !strings.Contains(err.Error(), test.label) || !strings.Contains(err.Error(), "Connection reset by peer") {
				t.Fatalf("failure missing direction or cause: %v", err)
			}
			if len(results) != 1 || results[0].Direction != test.complete || results[0].BitsPerSecond != 1000000 {
				t.Fatalf("completed direction missing: %+v", results)
			}
		})
	}
}

func TestMeasureIPerfRetriesSecondDirectionOnStartupFault(t *testing.T) {
	iperf := filepath.Join(t.TempDir(), "iperf3")
	script := `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '%s\n' '-J, --json output in JSON format'
  exit 0
fi
for arg in "$@"; do
  if [ "$arg" = "--json-stream" ]; then exit 2; fi
  if [ "$arg" = "-R" ] && [ ! -f "$0.retried" ]; then
    touch "$0.retried"
    printf '%s\n' 'iperf3: error - the server is busy running a test. try again later' >&2
    exit 1
  fi
done
printf '%s\n' '[  5]   0.00-1.00 sec  125 KBytes  1024 Kbits/sec' \
  '[  5]   0.00-5.00 sec  610 KBytes  999 Kbits/sec receiver'
`
	if err := os.WriteFile(iperf, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	job := protocol.SpeedJob{
		Address: "127.0.0.1", Port: 5201,
		Options: protocol.SpeedOptions{Protocol: "tcp", Direction: "both", Seconds: 5},
	}
	var samples []protocol.SpeedProgress
	results, err := measureIPerf(t.Context(), iperf, job, func(sample protocol.SpeedProgress) {
		samples = append(samples, sample)
	})
	if err != nil || len(results) != 2 || results[0].Direction != "forward" || results[1].Direction != "reverse" {
		t.Fatalf("second direction did not recover: %+v, %v", results, err)
	}
	if len(samples) != len(results) || samples[0].Direction != "forward" || samples[1].Direction != "reverse" {
		t.Fatalf("both directions should publish interval progress: %+v", samples)
	}
}

func TestIPerfResetRetryRequiresStartupState(t *testing.T) {
	const reset = `"error":"unable to receive control message - port may not be available, the other side may have stopped running, etc.: Connection reset by peer"`
	for _, test := range []struct {
		name, state string
		want        bool
	}{
		{"before starting", `"start":{"connected":[]},"intervals":[]`, true},
		{"connected", `"start":{"connected":[{}]},"intervals":[]`, false},
		{"test started", `"start":{"connected":[],"test_start":{}},"intervals":[]`, false},
		{"received samples", `"start":{"connected":[]},"intervals":[{}]`, false},
		{"missing state", `"start":{}`, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := decodeIPerf([]byte("{"+test.state+","+reset+"}"), "reverse", false, "", nil)
			var startup *iperfStartupError
			if err == nil || errors.As(err, &startup) != test.want {
				t.Fatalf("unexpected startup classification: %T %v", err, err)
			}
		})
	}
}

func TestIPerfUsesReceiverForUDP(t *testing.T) {
	payload := `{"end":{"sum":{"bits_per_second":20000000,"jitter_ms":0,"lost_percent":0},"sum_received":
		{"bits_per_second":18000000,"jitter_ms":0.62,"lost_percent":10}}}`
	got, err := decodeIPerf([]byte(payload), "reverse", true, "", nil)
	want := protocol.SpeedResult{Direction: "reverse", BitsPerSecond: 18000000, JitterMS: 0.62, LostPercent: 10}
	if err != nil || got != want {
		t.Fatalf("got %+v, %v, want %+v", got, err, want)
	}
	legacy := `{"end":{"sum":{"bits_per_second":18000000,"jitter_ms":0.62,"lost_percent":10}}}`
	got, err = decodeIPerf([]byte(legacy), "reverse", true, "", nil)
	if err != nil || got != want {
		t.Fatalf("legacy result %+v, %v, want %+v", got, err, want)
	}
	if _, err := decodeIPerf([]byte(`{"error":"connection refused"}`), "forward", true, "", nil); err == nil {
		t.Fatal("expected iperf3 failure to be reported")
	}
}

func TestBrowserSpeedRejectsUnboundRequests(t *testing.T) {
	speed := &browserSpeed{origin: "https://monitor.example.com", token: "secret", data: []byte("abcd"), active: make(chan struct{}, 1), quota: 256 << 20}
	check := func(method, path, origin, token string, want int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, protocol.SpeedHTTPPath+path, strings.NewReader("12345"))
		req.Header.Set("Origin", origin)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Access-Control-Request-Method", http.MethodGet)
		req.Header.Set("X-Speed-Bytes", "5")
		reply := httptest.NewRecorder()
		speed.ServeHTTP(reply, req)
		if reply.Code != want {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, reply.Code, want, reply.Body)
		}
		return reply
	}
	check(http.MethodGet, "download", "https://another.example.com", speed.token, http.StatusForbidden)
	check(http.MethodGet, "download", speed.origin, "bad", http.StatusUnauthorized)
	if reply := check(http.MethodOptions, "download", speed.origin, "", http.StatusNoContent); reply.Header().Get("Access-Control-Allow-Origin") != speed.origin {
		t.Fatal("configured origin did not receive preflight permission")
	}
	if reply := check(http.MethodGet, "download", speed.origin, speed.token, http.StatusOK); reply.Body.String() != "abcda" {
		t.Fatalf("download body mismatch: %s", reply.Body)
	}
	check(http.MethodPost, "upload", speed.origin, speed.token, http.StatusNoContent)
	speed.up = speed.quota
	check(http.MethodPost, "upload", speed.origin, speed.token, http.StatusTooManyRequests)
}

func TestBrowserSpeedReportsOnlyMeasuredUploadBytesAsTheyArrive(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var received atomic.Int64
		speed := &browserSpeed{token: "secret", active: make(chan struct{}, 1), quota: 1024, uploadBytes: &received}
		warmup := httptest.NewRequest(http.MethodPost, protocol.SpeedHTTPPath+"upload", strings.NewReader("warmup"))
		warmup.Header.Set("Authorization", "Bearer "+speed.token)
		warmupReply := httptest.NewRecorder()
		speed.ServeHTTP(warmupReply, warmup)
		if warmupReply.Code != http.StatusNoContent || received.Load() != 0 {
			t.Fatal("warmup should succeed without adding measured bytes")
		}

		reader, writer := io.Pipe()
		defer writer.Close()
		upload := httptest.NewRequest(http.MethodPost, protocol.SpeedHTTPPath+"upload?measure=1", reader)
		upload.ContentLength = 6
		upload.Header.Set("Authorization", "Bearer "+speed.token)
		reply, done := httptest.NewRecorder(), make(chan struct{})
		go func() {
			defer close(done)
			speed.ServeHTTP(reply, upload)
		}()
		if _, err := io.WriteString(writer, "abc"); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if received.Load() != 3 {
			t.Fatalf("expected 3 bytes while the request is open, got %d", received.Load())
		}
		if _, err := io.WriteString(writer, "def"); err != nil {
			t.Fatal(err)
		}
		_ = writer.Close()
		<-done
		if reply.Code != http.StatusNoContent || received.Load() != 6 {
			t.Fatalf("unexpected upload result: status %d, bytes %d", reply.Code, received.Load())
		}
	})
}

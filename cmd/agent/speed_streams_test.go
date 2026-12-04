package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"link-observatory/internal/protocol"
)

func TestIPerfParallelArguments(t *testing.T) {
	for _, test := range []struct {
		name, transport string
		streams, rate   int
		flags           []string
	}{
		{"legacy", "tcp", 0, 0, nil},
		{"tcp four streams", "tcp", 4, 0, []string{"-P", "4"}},
		{"udp one stream", "udp", 1, 20, []string{"-u", "-b", "20M"}},
		{"udp four streams", "udp", 4, 21, []string{"-P", "4", "-u", "-b", "5250000"}},
		{"udp eight streams", "udp", 8, 1, []string{"-P", "8", "-u", "-b", "125000"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			iperf := filepath.Join(t.TempDir(), "iperf3")
			script := `#!/bin/sh
printf '%s\n' "$@" > "$0.args"
printf '%s\n' '{"end":{"sum_received":{"bits_per_second":20000000,"jitter_ms":0.3,"lost_percent":1}}}'
`
			if err := os.WriteFile(iperf, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			job := protocol.SpeedJob{
				Address: "127.0.0.1", Port: 5201,
				Options: protocol.SpeedOptions{Protocol: test.transport, Direction: "reverse", Seconds: 5, Streams: test.streams, UDPMbps: test.rate},
			}
			results, err := measureIPerf(t.Context(), iperf, job, nil)
			if err != nil || len(results) != 1 || results[0].BitsPerSecond != 20000000 {
				t.Fatalf("unexpected result: %+v, %v", results, err)
			}
			args, err := os.ReadFile(iperf + ".args")
			if err != nil {
				t.Fatal(err)
			}
			want := []string{"-J", "-c", "127.0.0.1", "-p", "5201", "-t", "5", "--connect-timeout", "5000"}
			want = append(want, test.flags...)
			want = append(want, "-R")
			if got := strings.Fields(string(args)); !slices.Equal(got, want) {
				t.Fatalf("iPerf3 arguments = %q, want %q", got, want)
			}
		})
	}
}

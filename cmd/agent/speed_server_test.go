package main

import (
	"testing"

	"link-observatory/internal/protocol"
)

func TestIPerfServerReportsLocalThroughputAcrossTests(t *testing.T) {
	var report protocol.SpeedServerReport
	output := &iperfServerOutput{publish: func(value protocol.SpeedServerReport) { report = value }}
	feed := func(event string) { _, _ = output.Write([]byte(event + "\n")) }
	feed(`{"event":"error","data":"unable to receive cookie"}`)
	if report != (protocol.SpeedServerReport{}) {
		t.Fatal("idle listener errors should not display a failed test")
	}
	feed(`{"event":"start","data":{"test_start":{"protocol":"TCP","num_streams":4,"reverse":0,"bidir":0}}}`)
	feed(`{"event":"interval","data":{"sum":{"end":1,"bits_per_second":40e6,"omitted":true}}}`)
	if report.Forward.Status != protocol.SpeedRunning || report.Forward.ElapsedSeconds != 0 {
		t.Fatalf("omitted interval should not count: %+v", report)
	}
	_, _ = output.Write([]byte(`{"event":"interval","data":{"streams":[{"bits_per_second":10e6}],`))
	feed(`"sum":{"end":1,"bits_per_second":80e6}}}`)
	if report.Forward.ElapsedSeconds != 1 || report.Forward.BitsPerSecond != 80e6 || report.Reverse.Status != "" {
		t.Fatalf("missing the aggregate live receiving rate: %+v", report)
	}
	feed(`{"event":"end","data":{"sum_sent":{"bits_per_second":0},"sum_received":{"bits_per_second":75e6}}}`)
	if report.Forward.Status != protocol.SpeedDone || report.Forward.BitsPerSecond != 75e6 {
		t.Fatalf("missing the receiving average: %+v", report)
	}
	feed(`{"event":"start","data":{"test_start":{"protocol":"UDP","reverse":1,"bidir":0}}}`)
	feed(`{"event":"interval","data":{"sum":{"end":2,"bits_per_second":19e6}}}`)
	if report.Reverse.Status != protocol.SpeedRunning || report.Reverse.BitsPerSecond != 19e6 {
		t.Fatalf("missing the live sending rate: %+v", report)
	}
	feed(`{"event":"end","data":{"sum_sent":{"bits_per_second":20e6},"sum_received":{"bits_per_second":0}}}`)
	if report.Reverse.Status != protocol.SpeedDone || report.Reverse.Protocol != "udp" || report.Reverse.BitsPerSecond != 20e6 || report.Forward.BitsPerSecond != 75e6 {
		t.Fatalf("reverse test should use the local sending summary and keep the upload result: %+v", report)
	}
	feed(`{"event":"start","data":{"test_start":{"protocol":"TCP","reverse":0,"bidir":1}}}`)
	feed(`{"event":"interval","data":{"sum":{"end":1,"bits_per_second":41e6},"sum_bidir_reverse":{"end":1,"bits_per_second":42e6}}}`)
	if report.Forward.BitsPerSecond != 41e6 || report.Reverse.BitsPerSecond != 42e6 {
		t.Fatalf("missing bidirectional intervals: %+v", report)
	}
	feed(`{"event":"error","data":"control socket has closed unexpectedly"}`)
	if report.Forward.Status != protocol.SpeedFailed || report.Reverse.Status != protocol.SpeedFailed {
		t.Fatalf("failed test should stop showing a live rate: %+v", report)
	}
	feed(`{"event":"start","data":{"test_start":{"protocol":"TCP","reverse":0,"bidir":1}}}`)
	feed(`{"event":"end","data":{"sum_received":{"bits_per_second":100e6},"sum_sent_bidir_reverse":{"bits_per_second":120e6}}}`)
	if report.Forward.Status != protocol.SpeedDone || report.Forward.BitsPerSecond != 100e6 ||
		report.Reverse.Status != protocol.SpeedDone || report.Reverse.BitsPerSecond != 120e6 {
		t.Fatalf("listener did not report both averages after another test: %+v", report)
	}
}

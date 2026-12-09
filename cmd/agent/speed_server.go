package main

import (
	"bytes"
	"encoding/json"
	"strings"

	"link-observatory/internal/protocol"
)

type iperfServerOutput struct {
	publish func(protocol.SpeedServerReport)
	line    []byte
	skip    bool
	test    *iperfServerTest
	report  protocol.SpeedServerReport
}

type iperfServerTest struct {
	reverse bool
	bidir   bool
}

func (output *iperfServerOutput) Write(data []byte) (int, error) {
	size := len(data)
	for len(data) > 0 {
		line, rest, complete := bytes.Cut(data, []byte{'\n'})
		// A listener can serve several tests. Bound each line independently.
		if !output.skip && len(output.line)+len(line) <= 1<<20 {
			output.line = append(output.line, line...)
		} else {
			output.skip = true
		}
		if !complete {
			break
		}
		if !output.skip {
			output.readEvent(output.line)
		}
		output.line = output.line[:0]
		output.skip = false
		data = rest
	}
	return size, nil
}

type iperfServerInterval struct {
	End           float64  `json:"end"`
	BitsPerSecond *float64 `json:"bits_per_second"`
	Omitted       bool     `json:"omitted"`
}

type iperfServerFinal struct {
	Sent      *iperfSummary `json:"sum_sent"`
	Received  *iperfSummary `json:"sum_received"`
	SentBidir *iperfSummary `json:"sum_sent_bidir_reverse"`
}

func (output *iperfServerOutput) readEvent(line []byte) {
	var event iperfStreamEvent
	if json.Unmarshal(line, &event) != nil {
		return
	}
	before := output.report
	switch event.Kind {
	case "start":
		output.start(event.Data)
	case "interval":
		if output.test == nil {
			return
		}
		var interval struct {
			Sum          iperfServerInterval `json:"sum"`
			ReverseBidir iperfServerInterval `json:"sum_bidir_reverse"`
		}
		if json.Unmarshal(event.Data, &interval) == nil {
			output.measure(output.test.reverse, interval.Sum)
			if output.test.bidir {
				output.measure(true, interval.ReverseBidir)
			}
		}
	case "end":
		var summary iperfServerFinal
		if json.Unmarshal(event.Data, &summary) != nil {
			summary = iperfServerFinal{}
		}
		output.finish(summary)
	case "error":
		output.finish(iperfServerFinal{})
	}
	if output.report != before {
		output.publish(output.report)
	}
}

func (output *iperfServerOutput) start(data json.RawMessage) {
	output.finish(iperfServerFinal{})
	var start struct {
		Test struct {
			Protocol string `json:"protocol"`
			Reverse  int    `json:"reverse"`
			Bidir    int    `json:"bidir"`
		} `json:"test_start"`
	}
	if json.Unmarshal(data, &start) != nil {
		return
	}
	name := strings.ToLower(start.Test.Protocol)
	if name != "tcp" && name != "udp" {
		return
	}
	test := &iperfServerTest{reverse: start.Test.Reverse != 0, bidir: start.Test.Bidir != 0}
	output.test = test
	sample := protocol.SpeedServerSample{Protocol: name, Status: protocol.SpeedRunning}
	*output.sample(test.reverse) = sample
	if test.bidir {
		output.report.Reverse = sample
	}
}

func (output *iperfServerOutput) sample(reverse bool) *protocol.SpeedServerSample {
	if reverse {
		return &output.report.Reverse
	}
	return &output.report.Forward
}

func (output *iperfServerOutput) measure(reverse bool, interval iperfServerInterval) {
	sample := output.sample(reverse)
	if !interval.Omitted && interval.End > sample.ElapsedSeconds && interval.BitsPerSecond != nil && *interval.BitsPerSecond >= 0 {
		sample.BitsPerSecond = *interval.BitsPerSecond
		sample.ElapsedSeconds = interval.End
	}
}

func (output *iperfServerOutput) finish(summary iperfServerFinal) {
	if output.test == nil {
		return
	}
	// Report throughput as seen by the server: received on uploads and sent on downloads.
	if output.test.bidir {
		output.complete(false, summary.Received)
		output.complete(true, summary.SentBidir)
	} else if output.test.reverse {
		output.complete(true, summary.Sent)
	} else {
		output.complete(false, summary.Received)
	}
	output.test = nil
}

func (output *iperfServerOutput) complete(reverse bool, summary *iperfSummary) {
	sample := output.sample(reverse)
	sample.Status, sample.ElapsedSeconds, sample.BitsPerSecond = protocol.SpeedFailed, 0, 0
	if summary != nil && summary.BitsPerSecond != nil && *summary.BitsPerSecond >= 0 {
		sample.Status, sample.BitsPerSecond = protocol.SpeedDone, *summary.BitsPerSecond
	}
}

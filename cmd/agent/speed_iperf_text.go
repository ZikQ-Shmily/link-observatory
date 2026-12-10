package main

import (
	"math"
	"strconv"
	"strings"
)

func (stream *iperfStreamOutput) readTextLine(line string) {
	label, rest, ok := strings.Cut(line, "]")
	if !ok || !strings.HasPrefix(label, "[") {
		return
	}
	fields := strings.Fields(rest)
	if len(fields) > 0 && fields[0] == "local" {
		stream.active = true
		return
	}
	if len(fields) < 6 || fields[1] != "sec" || fields[5] != "Kbits/sec" {
		return
	}
	isSum := strings.TrimSpace(label[1:]) == "SUM"
	if isSum != (stream.textStreams > 1) {
		return
	}
	_, end, ok := strings.Cut(fields[0], "-")
	elapsed, elapsedErr := strconv.ParseFloat(end, 64)
	kilobits, rateErr := strconv.ParseFloat(fields[4], 64)
	rate := kilobits * 1000
	if !ok || elapsedErr != nil || rateErr != nil || !(elapsed > 0 && rate >= 0) || math.IsInf(elapsed, 0) || math.IsInf(rate, 0) {
		return
	}
	stream.active = true
	switch fields[len(fields)-1] {
	case "receiver":
		stream.summary.Received = iperfTextReceiver(rate, fields)
	case "sender", "(omitted)":
	default:
		stream.reportInterval(elapsed, rate)
	}
}

func iperfTextReceiver(rate float64, fields []string) *iperfSummary {
	summary := &iperfSummary{BitsPerSecond: &rate}
	if len(fields) < 11 || fields[7] != "ms" {
		return summary
	}
	jitter, jitterErr := strconv.ParseFloat(fields[6], 64)
	lost, total, ok := strings.Cut(fields[8], "/")
	lostPackets, lostErr := strconv.ParseUint(lost, 10, 64)
	totalPackets, totalErr := strconv.ParseUint(total, 10, 64)
	if !ok || jitterErr != nil || lostErr != nil || totalErr != nil || !(jitter >= 0) || math.IsInf(jitter, 0) || lostPackets > totalPackets {
		return summary
	}
	lostPercent := 100 * float64(lostPackets) / float64(max(1, totalPackets))
	summary.JitterMS, summary.LostPercent = &jitter, &lostPercent
	return summary
}

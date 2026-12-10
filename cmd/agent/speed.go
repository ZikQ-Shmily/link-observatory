package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"link-observatory/internal/protocol"
)

type speedRun struct {
	job          protocol.SpeedJob
	cancel       context.CancelFunc
	done         chan struct{}
	report       atomic.Pointer[protocol.SpeedPoll]
	serverReport atomic.Pointer[protocol.SpeedServerReport]
	uploadBytes  atomic.Int64
}

func runSpeed(ctx context.Context, state credentials) {
	manager := newManagerClient(state)
	var current *speedRun
	defer func() {
		if current != nil {
			current.stop()
		}
	}()
	for ctx.Err() == nil {
		iperf, _ := exec.LookPath("iperf3")
		var poll protocol.SpeedPoll
		if current != nil {
			poll = *current.report.Load()
			poll.ServerReport = current.serverReport.Load()
			poll.BrowserUploadBytes = current.uploadBytes.Load()
		}
		poll.IPerf = iperf != ""
		poll.IPerfMaxStreams = protocol.MaxIPerfStreams
		poll.BrowserMaxMiB = protocol.BrowserMaxQuotaMiB
		poll.BrowserMaxStreams = protocol.MaxBrowserStreams
		var job *protocol.SpeedJob
		err := manager.request(ctx, http.MethodPost, protocol.SpeedPollPath, poll, &job, true)
		if err == nil || authFailure(err) {
			if current != nil && (job == nil || job.ID != current.job.ID) {
				current.stop()
				current = nil
			}
			if job != nil && current == nil && validSpeedJob(*job) {
				current = startSpeedRun(ctx, *job, iperf)
			}
		}
		interval := 8 * time.Second
		if current != nil {
			interval = time.Second
			if current.job.Mode == protocol.SpeedProbe && current.job.Role == "listener" {
				interval = 2 * time.Second
			}
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func validSpeedJob(job protocol.SpeedJob) bool {
	if job.ID == "" || job.SecondsLeft < 1 || job.SecondsLeft > 300 {
		return false
	}
	if job.Mode == protocol.SpeedBrowser {
		origin, valid := protocol.SpeedOrigin(job.Origin)
		return job.Role == "listener" && valid && origin == job.Origin && len(job.BrowserToken) == 64
	}
	if !protocol.ValidSpeedPort(job.Port) {
		return false
	}
	if job.Role == "listener" {
		return job.Mode == protocol.SpeedServer || job.Mode == protocol.SpeedProbe
	}
	host, valid := protocol.NormalizeTargetAddress(job.Address)
	return job.Role == "client" && job.Mode == protocol.SpeedProbe && job.Options.Valid() && valid && host == job.Address
}

func startSpeedRun(parent context.Context, job protocol.SpeedJob, iperf string) *speedRun {
	ctx, cancel := context.WithTimeout(parent, time.Duration(job.SecondsLeft)*time.Second)
	run := &speedRun{job: job, cancel: cancel, done: make(chan struct{})}
	run.set(protocol.SpeedWaiting, nil, nil)
	go func() {
		defer close(run.done)
		defer cancel()
		var results []protocol.SpeedResult
		var err error
		switch {
		case job.Mode == protocol.SpeedBrowser:
			err = run.serveBrowser(ctx)
		case iperf == "":
			err = errors.New("主机未安装 iPerf3。")
		case job.Role == "listener":
			err = run.serveIPerf(ctx, iperf)
		default:
			run.set(protocol.SpeedRunning, nil, nil)
			results, err = measureIPerf(ctx, iperf, job, run.setProgress)
			if err == nil {
				run.set(protocol.SpeedDone, results, nil)
			}
		}
		if err != nil && ctx.Err() == nil {
			run.set(protocol.SpeedFailed, results, err)
		}
	}()
	return run
}

func (run *speedRun) set(status string, results []protocol.SpeedResult, err error) {
	report := &protocol.SpeedPoll{ID: run.job.ID, Status: status, Results: results}
	if err != nil {
		report.Error = err.Error()
	}
	run.report.Store(report)
}

func (run *speedRun) setProgress(progress protocol.SpeedProgress) {
	run.report.Store(&protocol.SpeedPoll{ID: run.job.ID, Status: protocol.SpeedRunning, Progress: &progress})
}

func (run *speedRun) stop() {
	run.cancel()
	<-run.done
}

type speedOutput struct {
	buffer bytes.Buffer
	limit  int
	ready  chan struct{}
}

func (output *speedOutput) Write(data []byte) (int, error) {
	n := min(len(data), output.limit-output.buffer.Len())
	_, _ = output.buffer.Write(data[:n])
	if output.ready != nil && bytes.Contains(output.buffer.Bytes(), []byte("Server listening on")) {
		close(output.ready)
		output.ready = nil
	}
	return len(data), nil
}

func (run *speedRun) serveIPerf(ctx context.Context, iperf string) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	port := strconv.Itoa(run.job.Port)
	args := []string{"-s", "-p", port, "--forceflush"}
	streaming := run.job.Mode == protocol.SpeedServer && supportsIPerfStreaming(ctx, iperf)
	if streaming {
		// JSON mode omits the listening banner. Check that the port is free before
		// using a loopback connection to confirm that the child has bound it.
		listener, err := net.Listen("tcp", ":"+port)
		if err != nil {
			return fmt.Errorf("无法绑定 iPerf3 端口：%w", err)
		}
		_ = listener.Close()
		args = append(args, "--json-stream")
	}
	cmd := speedCommand(ctx, iperf, args...)
	ready := make(chan struct{})
	var listening <-chan struct{} = ready
	stderr := &speedOutput{limit: 1024}
	cmd.Stdout, cmd.Stderr = &speedOutput{limit: 2048, ready: ready}, stderr
	if streaming {
		run.serverReport.Store(&protocol.SpeedServerReport{})
		cmd.Stdout = &iperfServerOutput{publish: func(report protocol.SpeedServerReport) { run.serverReport.Store(&report) }}
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("无法启动 iPerf3 服务端：%w", err)
	}
	if streaming {
		listening = iperfListening(ctx, port)
	}
	exit := make(chan error, 1)
	go func() { exit <- cmd.Wait() }()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case <-listening:
		run.set(protocol.SpeedReady, nil, nil)
	case <-ctx.Done():
		<-exit
		return ctx.Err()
	case <-timer.C:
		cancel()
		<-exit
		return errors.New("等待 iPerf3 监听端口超时。")
	case err := <-exit:
		return iperfError("无法启动 iPerf3 服务端", stderr.buffer.String(), err)
	}
	err := <-exit
	return iperfError("iPerf3 服务端已退出", stderr.buffer.String(), err)
}

func iperfListening(ctx context.Context, port string) <-chan struct{} {
	ready := make(chan struct{})
	go func() {
		tick := time.NewTicker(50 * time.Millisecond)
		defer tick.Stop()
		dialer := net.Dialer{Timeout: 200 * time.Millisecond}
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				for _, host := range []string{"127.0.0.1", "::1"} {
					if conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, port)); err == nil {
						_ = conn.Close()
						close(ready)
						return
					}
				}
			}
		}
	}()
	return ready
}

func measureIPerf(ctx context.Context, iperf string, job protocol.SpeedJob, progress func(protocol.SpeedProgress)) ([]protocol.SpeedResult, error) {
	directions := []string{job.Options.Direction}
	if job.Options.Direction == "both" {
		directions = []string{"forward", "reverse"}
	}
	jsonStream := progress != nil && supportsIPerfStreaming(ctx, iperf)
	results := make([]protocol.SpeedResult, 0, len(directions))
	var failures []error
	for _, direction := range directions {
		if ctx.Err() != nil {
			return results, ctx.Err()
		}
		result, err := iperfDirection(ctx, iperf, job, direction, len(results) > 0, jsonStream, progress)
		if err != nil {
			label := "探针 → 服务器"
			if direction == "reverse" {
				label = "服务器 → 探针"
			}
			failures = append(failures, fmt.Errorf("%s未完成。%w", label, err))
			continue
		}
		results = append(results, result)
	}
	return results, errors.Join(failures...)
}

func supportsIPerfStreaming(parent context.Context, iperf string) bool {
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	cmd := speedCommand(ctx, iperf, "--help")
	output := &speedOutput{limit: 64 << 10}
	cmd.Stdout, cmd.Stderr = output, output
	return cmd.Run() == nil && bytes.Contains(output.buffer.Bytes(), []byte("--json-stream "))
}

type iperfStartupError struct{ error }

func iperfDirection(parent context.Context, iperf string, job protocol.SpeedJob, direction string, retryHandoff, jsonStream bool, progress func(protocol.SpeedProgress)) (protocol.SpeedResult, error) {
	options := job.Options
	ctx, cancel := context.WithTimeout(parent, time.Duration(options.Seconds+12)*time.Second)
	defer cancel()
	var args []string
	if jsonStream || progress == nil {
		args = append(args, "-J")
	}
	args = append(args, "-c", job.Address, "-p", strconv.Itoa(job.Port), "-t", strconv.Itoa(options.Seconds), "--connect-timeout", "5000")
	streams := options.StreamCount()
	if streams > 1 {
		args = append(args, "-P", strconv.Itoa(streams))
	}
	udp := options.Protocol == "udp"
	if udp {
		bitrate := strconv.Itoa(options.UDPMbps) + "M"
		if streams > 1 {
			// iPerf3 applies the bitrate to each stream.
			bitrate = strconv.Itoa(options.UDPMbps * 1_000_000 / streams)
		}
		args = append(args, "-u", "-b", bitrate)
	}
	if direction == "reverse" {
		args = append(args, "-R")
	}
	var textStreams int
	switch {
	case jsonStream:
		args = append(args, "--json-stream", "--forceflush")
	case progress != nil:
		// Older iPerf3 versions flush interval output in text mode.
		args = append(args, "-f", "k", "--forceflush")
		textStreams = streams
	}
	result, err := runIPerfClient(ctx, iperf, direction, udp, args, textStreams, progress)
	var startup *iperfStartupError
	if !retryHandoff || !errors.As(err, &startup) {
		return result, err
	}
	// A successful client can exit before the listener closes its control connection.
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return result, ctx.Err()
	case <-timer.C:
		return runIPerfClient(ctx, iperf, direction, udp, args, textStreams, progress)
	}
}

func runIPerfClient(ctx context.Context, iperf, direction string, udp bool, args []string, textStreams int, progress func(protocol.SpeedProgress)) (protocol.SpeedResult, error) {
	cmd := speedCommand(ctx, iperf, args...)
	stdout, stderr := &speedOutput{limit: 256 << 10}, &speedOutput{limit: 1024}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	var stream *iperfStreamOutput
	if progress != nil {
		stream = &iperfStreamOutput{output: stdout, direction: direction, progress: progress, textStreams: textStreams}
		cmd.Stdout = stream
	}
	if textStreams > 0 {
		cmd.Env = append(cmd.Environ(), "LC_ALL=C")
	}
	err := cmd.Run()
	if ctx.Err() != nil {
		return protocol.SpeedResult{}, errors.New("iPerf3 测速超时。")
	}
	if stream != nil {
		if textStreams > 0 {
			var message string
			if err != nil {
				message = stderr.buffer.String()
			}
			return stream.summary.result(direction, udp, message, err, !stream.active)
		}
		if stream.active || stream.ended || stream.message != "" {
			startup := !stream.active && stream.ended && stream.summary.Received == nil && stream.summary.UDP == nil
			return stream.summary.result(direction, udp, stream.message, err, startup)
		}
	}
	return decodeIPerf(stdout.buffer.Bytes(), direction, udp, stderr.buffer.String(), err)
}

type iperfSummary struct {
	BitsPerSecond *float64 `json:"bits_per_second"`
	JitterMS      *float64 `json:"jitter_ms"`
	LostPercent   *float64 `json:"lost_percent"`
}

type iperfFinal struct {
	Received *iperfSummary `json:"sum_received"`
	UDP      *iperfSummary `json:"sum"`
}

type iperfStreamOutput struct {
	output      *speedOutput
	direction   string
	progress    func(protocol.SpeedProgress)
	textStreams int
	offset      int
	elapsed     float64
	active      bool
	ended       bool
	message     string
	summary     iperfFinal
}

type iperfStreamEvent struct {
	Kind string          `json:"event"`
	Data json.RawMessage `json:"data"`
}

func (stream *iperfStreamOutput) Write(data []byte) (int, error) {
	_, _ = stream.output.Write(data)
	buffer := stream.output.buffer.Bytes()
	for {
		remaining := buffer[stream.offset:]
		newline := bytes.IndexByte(remaining, '\n')
		if newline < 0 {
			break
		}
		if stream.textStreams > 0 {
			stream.readTextLine(string(remaining[:newline]))
		} else {
			stream.readEvent(remaining[:newline])
		}
		stream.offset += newline + 1
	}
	return len(data), nil
}

func (stream *iperfStreamOutput) readEvent(line []byte) {
	var event iperfStreamEvent
	if json.Unmarshal(line, &event) != nil {
		return
	}
	switch event.Kind {
	case "start":
		stream.active = true
	case "interval":
		stream.active = true
		var interval struct {
			Sum struct {
				End           float64  `json:"end"`
				BitsPerSecond *float64 `json:"bits_per_second"`
			} `json:"sum"`
		}
		if json.Unmarshal(event.Data, &interval) == nil && interval.Sum.BitsPerSecond != nil {
			stream.reportInterval(interval.Sum.End, *interval.Sum.BitsPerSecond)
		}
	case "error":
		_ = json.Unmarshal(event.Data, &stream.message)
	case "end":
		stream.ended = len(event.Data) > 0 && event.Data[0] == '{' && json.Unmarshal(event.Data, &stream.summary) == nil
	}
}

func (stream *iperfStreamOutput) reportInterval(elapsed, rate float64) {
	if elapsed > stream.elapsed && rate >= 0 {
		stream.elapsed = elapsed
		stream.progress(protocol.SpeedProgress{Direction: stream.direction, ElapsedSeconds: elapsed, BitsPerSecond: rate})
	}
}

func decodeIPerf(data []byte, direction string, udp bool, stderr string, cmdError error) (protocol.SpeedResult, error) {
	var report struct {
		Error     string            `json:"error"`
		Intervals []json.RawMessage `json:"intervals"`
		Start     struct {
			Connected []json.RawMessage `json:"connected"`
			TestStart json.RawMessage   `json:"test_start"`
		} `json:"start"`
		End iperfFinal `json:"end"`
	}
	if json.Unmarshal(data, &report) != nil {
		return protocol.SpeedResult{}, iperfError("无法读取 iPerf3 测速结果", stderr, cmdError)
	}
	startup := report.Start.TestStart == nil && report.Start.Connected != nil && len(report.Start.Connected) == 0 &&
		report.Intervals != nil && len(report.Intervals) == 0
	return report.End.result(direction, udp, report.Error, cmdError, startup)
}

func (summary iperfFinal) result(direction string, udp bool, message string, cmdError error, startup bool) (protocol.SpeedResult, error) {
	if message != "" || cmdError != nil {
		err := iperfError("iPerf3 测速失败", message, cmdError)
		message = strings.ToLower(message)
		handoffFailure := strings.Contains(message, "server is busy running a test") ||
			strings.Contains(message, "unable to receive control message") && strings.Contains(message, "connection reset by peer") ||
			strings.Contains(message, "unable to connect to server") && strings.Contains(message, "connection refused")
		if startup && handoffFailure {
			err = &iperfStartupError{err}
		}
		return protocol.SpeedResult{}, err
	}
	stats := summary.Received
	if udp && (stats == nil || stats.JitterMS == nil || stats.LostPercent == nil) {
		stats = summary.UDP
	}
	if stats == nil || stats.BitsPerSecond == nil || *stats.BitsPerSecond < 0 {
		return protocol.SpeedResult{}, errors.New("iPerf3 未返回接收速率。")
	}
	result := protocol.SpeedResult{Direction: direction, BitsPerSecond: *stats.BitsPerSecond}
	if udp {
		if stats.JitterMS == nil || stats.LostPercent == nil || *stats.JitterMS < 0 ||
			*stats.LostPercent < 0 || *stats.LostPercent > 100 {
			return protocol.SpeedResult{}, errors.New("iPerf3 未返回有效的 UDP 丢包率和抖动。")
		}
		result.JitterMS, result.LostPercent = *stats.JitterMS, *stats.LostPercent
	}
	return result, nil
}

func iperfError(prefix, details string, err error) error {
	details = strings.TrimSpace(details)
	if details == "" && err != nil {
		details = err.Error()
	}
	if details != "" {
		return fmt.Errorf("%s：%s", prefix, details)
	}
	return errors.New(prefix)
}

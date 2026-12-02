package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"link-observatory/internal/protocol"
)

type speedRun struct {
	job    protocol.SpeedJob
	cancel context.CancelFunc
	done   chan struct{}
	report atomic.Pointer[protocol.SpeedPoll]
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
		poll := protocol.SpeedPoll{IPerf: iperf != ""}
		if current != nil {
			poll = *current.report.Load()
			poll.IPerf = iperf != ""
		}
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
			interval = 2 * time.Second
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
			results, err = measureIPerf(ctx, iperf, job)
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
	cmd := speedCommand(ctx, iperf, "-s", "-p", strconv.Itoa(run.job.Port), "--forceflush")
	ready := make(chan struct{})
	stderr := &speedOutput{limit: 1024}
	cmd.Stdout, cmd.Stderr = &speedOutput{limit: 2048, ready: ready}, stderr
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("无法启动 iPerf3 服务端：%w", err)
	}
	exit := make(chan error, 1)
	go func() { exit <- cmd.Wait() }()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case <-ready:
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

func measureIPerf(ctx context.Context, iperf string, job protocol.SpeedJob) ([]protocol.SpeedResult, error) {
	directions := []string{job.Options.Direction}
	if job.Options.Direction == "both" {
		directions = []string{"forward", "reverse"}
	}
	results := make([]protocol.SpeedResult, 0, len(directions))
	var failures []error
	for _, direction := range directions {
		if ctx.Err() != nil {
			return results, ctx.Err()
		}
		result, err := iperfDirection(ctx, iperf, job, direction, len(results) > 0)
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

type iperfStartupError struct{ error }

func iperfDirection(parent context.Context, iperf string, job protocol.SpeedJob, direction string, retryHandoff bool) (protocol.SpeedResult, error) {
	options := job.Options
	ctx, cancel := context.WithTimeout(parent, time.Duration(options.Seconds+12)*time.Second)
	defer cancel()
	args := []string{"-J", "-c", job.Address, "-p", strconv.Itoa(job.Port), "-t", strconv.Itoa(options.Seconds), "--connect-timeout", "5000"}
	udp := options.Protocol == "udp"
	if udp {
		args = append(args, "-u", "-b", strconv.Itoa(options.UDPMbps)+"M")
	}
	if direction == "reverse" {
		args = append(args, "-R")
	}
	result, err := runIPerfClient(ctx, iperf, direction, udp, args)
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
		return runIPerfClient(ctx, iperf, direction, udp, args)
	}
}

func runIPerfClient(ctx context.Context, iperf, direction string, udp bool, args []string) (protocol.SpeedResult, error) {
	cmd := speedCommand(ctx, iperf, args...)
	stdout, stderr := &speedOutput{limit: 256 << 10}, &speedOutput{limit: 1024}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err := cmd.Run()
	if ctx.Err() != nil {
		return protocol.SpeedResult{}, errors.New("iPerf3 测速超时。")
	}
	return decodeIPerf(stdout.buffer.Bytes(), direction, udp, stderr.buffer.String(), err)
}

func decodeIPerf(data []byte, direction string, udp bool, stderr string, cmdError error) (protocol.SpeedResult, error) {
	type summary struct {
		BitsPerSecond *float64 `json:"bits_per_second"`
		JitterMS      *float64 `json:"jitter_ms"`
		LostPercent   *float64 `json:"lost_percent"`
	}
	var report struct {
		Error     string            `json:"error"`
		Intervals []json.RawMessage `json:"intervals"`
		Start     struct {
			Connected []json.RawMessage `json:"connected"`
			TestStart json.RawMessage   `json:"test_start"`
		} `json:"start"`
		End struct {
			Received *summary `json:"sum_received"`
			UDP      *summary `json:"sum"`
		} `json:"end"`
	}
	if json.Unmarshal(data, &report) != nil {
		return protocol.SpeedResult{}, iperfError("无法读取 iPerf3 测速结果", stderr, cmdError)
	}
	if report.Error != "" || cmdError != nil {
		err := iperfError("iPerf3 测速失败", report.Error, cmdError)
		message := strings.ToLower(report.Error)
		handoffFailure := strings.Contains(message, "server is busy running a test") ||
			strings.Contains(message, "unable to receive control message") && strings.Contains(message, "connection reset by peer") ||
			strings.Contains(message, "unable to connect to server") && strings.Contains(message, "connection refused")
		if handoffFailure && report.Start.TestStart == nil &&
			report.Start.Connected != nil && len(report.Start.Connected) == 0 &&
			report.Intervals != nil && len(report.Intervals) == 0 {
			err = &iperfStartupError{err}
		}
		return protocol.SpeedResult{}, err
	}
	stats := report.End.Received
	if udp && (stats == nil || stats.JitterMS == nil || stats.LostPercent == nil) {
		stats = report.End.UDP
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

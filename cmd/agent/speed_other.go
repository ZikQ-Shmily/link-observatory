//go:build !linux

package main

import (
	"context"
	"os/exec"
)

func speedCommand(ctx context.Context, program string, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, program, args...)
}

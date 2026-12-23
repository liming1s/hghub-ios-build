// Package iosproxy embeds sing-box as an in-process library for the iOS app.
//
// The Rust side writes the sing-box JSON config to
//   $TMPDIR/hg_proxy_<port>.json
// and calls Start(port). On failure the error text is written to
//   $TMPDIR/hg_proxy_<port>.err
// so that Rust can read it without dealing with NSString/NSError.
package iosproxy

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	_ "github.com/sagernet/gomobile"

	"github.com/sagernet/sing-box"
	"github.com/sagernet/sing-box/include"
	"github.com/sagernet/sing-box/option"
	"github.com/sagernet/sing/common/json"
)

type instance struct {
	box    *box.Box
	cancel context.CancelFunc
}

var (
	mu     sync.Mutex
	active = make(map[int32]*instance)
)

func configPath(port int32) string {
	return filepath.Join(os.TempDir(), fmt.Sprintf("hg_proxy_%d.json", port))
}

func errorPath(port int32) string {
	return filepath.Join(os.TempDir(), fmt.Sprintf("hg_proxy_%d.err", port))
}

// Start reads the config JSON for port from the temp file and starts an
// in-process sing-box instance. On failure the reason is written to the err file.
func Start(port int32) (err error) {
	defer func() {
		if err != nil {
			_ = os.WriteFile(errorPath(port), []byte(err.Error()), 0o600)
		}
	}()

	content, err := os.ReadFile(configPath(port))
	if err != nil {
		return err
	}

	mu.Lock()
	defer mu.Unlock()
	if old, ok := active[port]; ok {
		old.cancel()
		old.box.Close()
		delete(active, port)
	}

	ctx, cancel := context.WithCancel(include.Context(context.Background()))
	options, err := json.UnmarshalExtendedContext[option.Options](ctx, content)
	if err != nil {
		cancel()
		return err
	}
	boxInstance, err := box.New(box.Options{Context: ctx, Options: options})
	if err != nil {
		cancel()
		return err
	}
	if err = boxInstance.Start(); err != nil {
		boxInstance.Close()
		cancel()
		return err
	}
	active[port] = &instance{box: boxInstance, cancel: cancel}
	_ = os.Remove(errorPath(port))
	return nil
}

// Stop stops the sing-box instance listening on port (if any).
func Stop(port int32) {
	mu.Lock()
	defer mu.Unlock()
	if old, ok := active[port]; ok {
		old.cancel()
		old.box.Close()
		delete(active, port)
	}
}

// Running reports whether an instance is running for port.
func Running(port int32) bool {
	mu.Lock()
	defer mu.Unlock()
	_, ok := active[port]
	return ok
}

package native

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
)

const (
	frameInitialBuffer = 64 << 10
	frameLimit         = 32 << 20
)

// frameScanner reads one JSONL frame per line from a protocol stream. Its
// buffer grows on demand. An oversized frame ends the scan unless the
// protocol supplies a compact replacement.
type frameScanner struct {
	oversized func(prefix []byte) []byte
	reader    io.Reader
	limit     int
	buf       []byte
	start     int
	end       int
	frame     []byte
	err       error
	readErr   error
	eof       bool
	done      bool
}

func newFrameScanner(reader io.Reader) *frameScanner {
	return &frameScanner{reader: reader, limit: frameLimit}
}

// Scan advances to the next frame. It returns false at the end of the stream
// or on failure; Err tells which.
func (s *frameScanner) Scan() bool {
	s.frame = nil
	if s.done {
		return false
	}
	scanned := 0
	for {
		line := s.buf[s.start:s.end]
		newline := bytes.IndexByte(line[scanned:], '\n')
		if newline >= 0 {
			newline += scanned
			if newline+1 <= s.limit {
				s.frame = trimFrame(line[:newline])
				s.start += newline + 1
				return true
			}
		}
		if len(line) >= s.limit {
			if s.oversized != nil {
				if replacement := s.oversized(line[:s.limit]); replacement != nil {
					return s.discardLine(newline, replacement)
				}
			}
			return s.fail(fmt.Errorf("protocol frame exceeds %d bytes: %w", s.limit, bufio.ErrTooLong))
		}
		scanned = len(line)
		if s.readErr != nil {
			return s.fail(s.readErr)
		}
		if s.eof {
			s.done = true
			if s.end == s.start {
				return false
			}
			s.frame = trimFrame(s.buf[s.start:s.end])
			s.start = s.end
			return true
		}
		s.fill()
	}
}

// discardLine keeps any bytes after the delimiter for the next Scan.
func (s *frameScanner) discardLine(newline int, replacement []byte) bool {
	for newline < 0 {
		s.start, s.end = 0, 0
		if s.readErr != nil {
			return s.fail(s.readErr)
		}
		if s.eof {
			break
		}
		s.buf = s.buf[:min(len(s.buf), frameInitialBuffer)]
		s.fill()
		newline = bytes.IndexByte(s.buf[:s.end], '\n')
	}
	s.start += newline + 1
	s.frame = replacement
	return true
}

func (s *frameScanner) fill() {
	if s.start > 0 {
		s.end = copy(s.buf, s.buf[s.start:s.end])
		s.start = 0
	}
	if s.end == len(s.buf) {
		size := max(2*len(s.buf), frameInitialBuffer)
		size = min(size, s.limit+1)
		grown := make([]byte, size)
		copy(grown, s.buf[:s.end])
		s.buf = grown
	}
	n, err := s.reader.Read(s.buf[s.end:])
	if n > 0 {
		s.end += n
	}
	if errors.Is(err, io.EOF) {
		s.eof = true
	} else if err != nil {
		s.readErr = err
	}
}

func (s *frameScanner) fail(err error) bool {
	s.err, s.frame, s.done = err, nil, true
	s.buf, s.start, s.end = nil, 0, 0
	return false
}

// Bytes returns the current frame. It is valid until the next Scan.
func (s *frameScanner) Bytes() []byte { return s.frame }

// Err returns the failure that ended the scan, or nil after a clean EOF.
func (s *frameScanner) Err() error { return s.err }

func trimFrame(line []byte) []byte {
	if n := len(line); n > 0 && line[n-1] == '\r' {
		return line[:n-1]
	}
	return line
}

#!/usr/bin/env python3
"""A fake serial device for testing SerialBench without hardware (macOS/Linux).

Creates a pseudo-terminal and prints its path; connect SerialBench to that path.

    python3 tools/fake_device.py --echo --tick 1 --save received.bin

  --echo        send every received byte straight back
  --upper       echo, but upper-case letters (makes echo easy to tell apart)
  --tick SECS   print "tick N" every SECS seconds
  --save FILE   append every received byte to FILE (to verify file sends)
"""
import argparse, os, select, sys, time, tty

ap = argparse.ArgumentParser()
ap.add_argument("--echo", action="store_true")
ap.add_argument("--upper", action="store_true")
ap.add_argument("--tick", type=float, default=0)
ap.add_argument("--save")
args = ap.parse_args()

master, slave = os.openpty()
tty.setraw(master)
tty.setraw(slave)
path = os.ttyname(slave)
print(f"Fake device ready at: {path}", flush=True)

out = open(args.save, "ab", buffering=0) if args.save else None
total, n, next_tick = 0, 0, time.monotonic() + (args.tick or 1e9)
try:
    while True:
        timeout = max(0, next_tick - time.monotonic())
        r, _, _ = select.select([master], [], [], timeout)
        if r:
            try:
                data = os.read(master, 65536)
            except OSError:  # other side closed; keep waiting for a reopen
                time.sleep(0.05)
                continue
            total += len(data)
            if out:
                out.write(data)
            if args.echo or args.upper:
                os.write(master, data.upper() if args.upper else data)
            print(f"\rreceived {total} bytes", end="", file=sys.stderr, flush=True)
        if args.tick and time.monotonic() >= next_tick:
            n += 1
            os.write(master, f"tick {n} °C café \x1b[32mgreen\x1b[0m\r\n".encode())
            next_tick += args.tick
except KeyboardInterrupt:
    pass

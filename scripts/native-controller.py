"""Keep the native harness tied to the lifetime of the extension host."""
import selectors
import signal
import subprocess
import sys

stopping = False


def stop(*_):
    global stopping
    stopping = True


for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, stop)

with selectors.DefaultSelector() as selector:
    selector.register(sys.stdin, selectors.EVENT_READ)
    with subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, start_new_session=True) as child:
        while child.poll() is None:
            if stopping or selector.select(timeout=0.25):
                child.terminate()
                break
        sys.exit(child.wait())

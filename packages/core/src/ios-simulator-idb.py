"""Private stdio worker. Device operations use the installed public idb client."""
import asyncio
from collections import deque
import json
import logging
from pathlib import Path
import sys

from idb.common.hid import text_to_events
from idb.common.types import AccessibilityInfoOptions, DomainSocketAddress, HIDButtonType, HIDDelay, HIDDirection, HIDPress, HIDTouch, Point
from idb.grpc.client import Client


# Keyboard/Keypad page usages (UIKeyboardHIDUsage). Home below is the device button.
KEY_USAGES = {
    "Enter": 0x28, "Backspace": 0x2A, "Delete": 0x4C,
    "ArrowRight": 0x4F, "ArrowLeft": 0x50, "ArrowDown": 0x51, "ArrowUp": 0x52,
}


def reply(message):
    data = json.dumps(message, separators=(",", ":"))
    if len(data) > 32 * 1024 * 1024:
        raise ValueError("Oversized idb response")
    print(data, flush=True)


class Pointer:
    def __init__(self, client, screen):
        self.client = client
        self.screen = screen
        self.gesture = None
        self.recent = deque(maxlen=32)
        self.lock = asyncio.Lock()
        self.timer = None

    async def events(self):
        while True:
            item = await self.queue.get()
            if item is None:
                return
            event, sent = item
            yield event
            # The public client advances the iterator after writing the event to gRPC.
            if not sent.done():
                sent.set_result(None)

    async def emit(self, direction):
        sent = asyncio.get_running_loop().create_future()
        self.queue.put_nowait((HIDPress(HIDTouch(Point(*self.point)), direction), sent))
        done, _ = await asyncio.wait((sent, self.rpc), timeout=1, return_when=asyncio.FIRST_COMPLETED)
        if self.rpc in done:
            await self.rpc
            raise RuntimeError("Pointer stream ended")
        if sent not in done:
            raise TimeoutError("Pointer write timed out")

    async def finish(self):
        if self.gesture is None:
            return
        self.recent.append(self.gesture)
        self.gesture = None
        if self.timer:
            self.timer.cancel()
        try:
            await self.emit(HIDDirection.UP)
            self.queue.put_nowait(None)
            await asyncio.wait_for(self.rpc, 1)
        except (Exception, asyncio.CancelledError):
            self.rpc.cancel()
            await asyncio.gather(self.rpc, return_exceptions=True)
            # Only a release is safe after an ambiguous stream failure.
            await asyncio.wait_for(self.client.send_events([HIDPress(HIDTouch(Point(*self.point)), HIDDirection.UP)]), 1)
            raise

    async def reset(self, gesture=None, sequence=None):
        async with self.lock:
            if gesture is None or (self.gesture == gesture and self.sequence == sequence):
                await self.finish()

    async def request(self, op):
        async with self.lock:
            gesture, phase, seq = op["gesture"], op["phase"], op["sequence"]
            if phase == "down":
                if self.gesture is not None or gesture in self.recent or seq != 0:
                    return {"status": "rejected"}
                if not self.screen or not self.screen.width_points or not self.screen.height_points:
                    return {"status": "unavailable"}
                logical = (self.screen.width_points, self.screen.height_points)
                # idb takes UIKit logical coordinates in the current orientation. The
                # public describe dimensions can stay in their natural device order.
                if (op["width"], op["height"]) not in (logical, logical[::-1]):
                    return {"status": "rejected"}
                self.size = (op["width"], op["height"])
                self.gesture = gesture
                self.queue = asyncio.Queue(maxsize=2)
                self.rpc = asyncio.create_task(self.client.hid(self.events()))
                self.deadline = asyncio.get_running_loop().time() + 60
            elif self.gesture != gesture:
                return {"status": "rejected"}
            elif asyncio.get_running_loop().time() >= self.deadline:
                await self.finish()
                return {"status": "rejected"}
            elif phase != "cancel" and (seq != self.sequence + 1 or self.size != (op["width"], op["height"])):
                await self.finish()
                return {"status": "rejected"}

            self.sequence = seq
            if phase in ("down", "move", "up"):
                self.point = (op["x"], op["y"])
            try:
                loop = asyncio.get_running_loop()
                # UIKit coalesces an initial displacement delivered in the same
                # display tick as down. Let it consume each displacement before up.
                if phase == "move" or (phase == "up" and self.last_phase == "move"):
                    await asyncio.sleep(max(0, self.last_emit + 1 / 30 - loop.time()))
                if phase in ("up", "cancel"):
                    await self.finish()
                else:
                    if phase in ("down", "move"):
                        await self.emit(HIDDirection.DOWN)
                        self.last_emit = loop.time()
                        self.last_phase = phase
                    if self.timer:
                        self.timer.cancel()
                    # A lost browser cannot keep a finger down on a connected device.
                    self.timer = loop.call_at(min(self.deadline, loop.time() + 2),
                        lambda: asyncio.create_task(self.reset(gesture, seq)))
                return {"status": "accepted"}
            except (Exception, asyncio.CancelledError):
                await self.finish()
                raise


async def execute(client, pointer, op):
    kind = op["type"]
    if kind == "pointerReady":
        # Establish the HID service without applying a touch, key, or button.
        await client.send_events([HIDDelay(0)])
        return True
    if kind == "pointer":
        return await pointer.request(op)
    if kind == "pointerReset":
        await pointer.reset()
        return True
    if kind == "hierarchy":
        result = await client.accessibility_info(None, AccessibilityInfoOptions(nested=True))
        # XCTest dictionaries can enumerate identical attributes in different orders.
        return json.loads(result.json, object_pairs_hook=lambda pairs: dict(sorted(pairs)))
    if pointer.gesture is not None:
        raise RuntimeError("A simulator touch is already active")
    if kind in ("tap", "longPress"):
        await client.tap(op["x"], op["y"], 1 if kind == "longPress" else None)
    elif kind == "swipe":
        duration = op.get("durationMs")
        await client.swipe((op["fromX"], op["fromY"]), (op["toX"], op["toY"]),
                           None if duration is None else duration / 1000)
    elif kind == "inputText":
        # Conversion completes before the first HID event. Delegate characters
        # outside this keyboard map to the CLI fallback before sending any input.
        try:
            text_to_events(op["text"])
        except Exception:
            return False
        await client.text(op["text"])
    elif kind == "key" and op["key"] == "Home":
        await client.button(HIDButtonType.HOME)
    elif kind == "key" and op["key"] in KEY_USAGES:
        await client.key(KEY_USAGES[op["key"]])
    else:
        return False
    return True


async def main():
    address = DomainSocketAddress(sys.argv[1])
    async with Client.build(address, logging.getLogger("simulator"), exchange_metadata=False) as client:
        info = await client.describe()
        peer = info.companion_info
        if (info.udid != sys.argv[2] or info.target_type != "simulator"
                or info.state != "Booted" or not (info.os_version or "").startswith("iOS ")
                or not peer or peer.udid != info.udid or peer.address != address):
            raise ValueError("Unexpected idb target")
        reply({"ready": info.udid})
        pointer = Pointer(client, info.screen_dimensions)
        reader = asyncio.StreamReader(limit=64 * 1024)
        await asyncio.get_running_loop().connect_read_pipe(
            lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
        # A queued operation is held in the host until its predecessor replies.
        # A cancel message interrupts only its matching RPC; EOF closes this client.
        active = {}

        async def dispatch(request):
            call_id = request["id"]
            try:
                result = await execute(client, pointer, request["op"])
                reply({"id": call_id, "result": result})
            except asyncio.CancelledError:
                reply({"id": call_id, "error": "cancelled"})
            except Exception as exc:
                reply({"id": call_id, "error": type(exc).__name__})
            finally:
                active.pop(call_id, None)

        try:
            async for line in reader:
                request = json.loads(line)
                if "cancel" in request:
                    job = active.get(request["cancel"])
                    if job and not job.done():
                        job.cancel()
                elif not active:
                    task = asyncio.create_task(dispatch(request))
                    active[request["id"]] = task
                    # Enter the cancellation handler before reading another line.
                    await asyncio.sleep(0)
                else:
                    raise RuntimeError("Concurrent idb dispatch")
        finally:
            jobs = list(active.values())
            for job in jobs:
                job.cancel()
            await asyncio.gather(*jobs, return_exceptions=True)
            await pointer.reset()


try:
    asyncio.run(main())
finally:
    # EOF also reaches this path if the host is terminated before its exit hooks.
    socket = Path(sys.argv[1])
    try:
        socket.unlink(missing_ok=True)
        socket.parent.rmdir()
    except FileNotFoundError:
        pass

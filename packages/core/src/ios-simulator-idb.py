"""Private stdio worker. Device operations use the installed public idb client."""
import asyncio
import json
import logging
from pathlib import Path
import sys

from idb.common.hid import text_to_events
from idb.common.types import AccessibilityInfoOptions, DomainSocketAddress, HIDButtonType
from idb.grpc.client import Client


def reply(message):
    data = json.dumps(message, separators=(",", ":"))
    if len(data) > 32 * 1024 * 1024:
        raise ValueError("Oversized idb response")
    print(data, flush=True)


async def execute(client, op):
    kind = op["type"]
    if kind == "hierarchy":
        result = await client.accessibility_info(None, AccessibilityInfoOptions(nested=True))
        return json.loads(result.json)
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
    elif kind == "key" and op["key"] == "Enter":
        await client.key(40)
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
        reader = asyncio.StreamReader(limit=64 * 1024)
        await asyncio.get_running_loop().connect_read_pipe(
            lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
        # A queued operation is held in the host until its predecessor replies.
        # A cancel message interrupts only its matching RPC; EOF closes this client.
        active = {}

        async def dispatch(request):
            call_id = request["id"]
            try:
                result = await execute(client, request["op"])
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

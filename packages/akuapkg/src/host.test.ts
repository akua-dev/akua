import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { guestPanic } from "./host"

const stderr = (text: string) => new TextEncoder().encode(text)

describe("guest panic report", () => {
  it.effect("reads the message of the standard Rust panic report, not its location", () =>
    Effect.sync(() => {
      const report = [
        "{\"level\":\"INFO\",\"fields\":{\"message\":\"render\"}}",
        "",
        "thread 'main' panicked at /cargo/kcl-runtime-0.13.0/src/value/val_len.rs:24:18:",
        "object of type 'NoneType' has no len()",
        "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
        ""
      ].join("\n")
      expect(guestPanic(stderr(report))).toBe("object of type 'NoneType' has no len()")
    })
  )

  it.effect("keeps a multi-line message whole", () =>
    Effect.sync(() => {
      expect(guestPanic(stderr("thread 'main' panicked at src/a.rs:1:1:\nfirst\nsecond\n"))).toBe("first\nsecond")
    })
  )

  it.effect("finds nothing when the guest reported no panic", () =>
    Effect.sync(() => {
      expect(guestPanic(stderr("{\"error\":\"bad request\"}\n"))).toBeUndefined()
      expect(guestPanic(new Uint8Array())).toBeUndefined()
    })
  )
})

import { afterEach, describe, expect, it, vi } from "vitest"

import { focusFirstInvalid } from "../../apps/web/src/lib/form-focus"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("focusFirstInvalid", () => {
  it("waits a frame, then focuses and centres the first enabled invalid field", () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback)
    )
    const field = {
      focus: vi.fn<HTMLElement["focus"]>(),
      scrollIntoView: vi.fn<HTMLElement["scrollIntoView"]>(),
    }
    const querySelector = vi.fn<(selector: string) => typeof field>(() => field)
    focusFirstInvalid({ querySelector } as unknown as HTMLFormElement)

    // React has not rendered the validation result yet.
    expect(querySelector).not.toHaveBeenCalled()
    frames[0]!(0)
    expect(querySelector).toHaveBeenCalledWith(
      "[aria-invalid='true']:not(:disabled)"
    )
    expect(field.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(field.scrollIntoView).toHaveBeenCalledWith({
      block: "center",
      behavior: "instant",
    })
  })

  it("does nothing when the form is gone or every field is valid", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      callback(0)
    )
    expect(() => focusFirstInvalid(null)).not.toThrow()
    expect(() =>
      focusFirstInvalid({
        querySelector: () => null,
      } as unknown as HTMLFormElement)
    ).not.toThrow()
  })
})

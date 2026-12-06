// Keep a stable token while the displayed contents of the swipe lane stay still.
// Comparing to the last accepted patch also catches many small displacements.
export function createScrollLaneEvidence(x: number, y: number, horizontal: boolean) {
  const canvas = document.createElement("canvas")
  canvas.width = horizontal ? 48 : 32
  canvas.height = horizontal ? 32 : 48
  const context = canvas.getContext("2d", { willReadFrequently: true })
  let source: string | undefined
  let width = 0
  let height = 0
  let baseline: Uint8ClampedArray | undefined
  let stamp = {}

  return (image: HTMLImageElement): object => {
    if (image.currentSrc === source && width === image.naturalWidth && height === image.naturalHeight) return stamp
    source = image.currentSrc

    if (width !== image.naturalWidth || height !== image.naturalHeight) baseline = undefined
    width = image.naturalWidth
    height = image.naturalHeight

    try {
      if (context && width && height) {
        const w = width * (horizontal ? 0.3 : 0.18)
        const h = height * (horizontal ? 0.18 : 0.3)
        const left = Math.max(0, Math.min(width - w, x * width - w / 2))
        const top = Math.max(0, Math.min(height - h, y * height - h / 2))
        context.drawImage(image, left, top, w, h, 0, 0, canvas.width, canvas.height)
        const data = context.getImageData(0, 0, canvas.width, canvas.height).data

        if (baseline) {
          let changed = 0

          for (let i = 0; i < data.length; i += 4) {
            if (
              Math.max(
                Math.abs(data[i]! - baseline[i]!),
                Math.abs(data[i + 1]! - baseline[i + 1]!),
                Math.abs(data[i + 2]! - baseline[i + 2]!),
              ) > 12 &&
              ++changed >= 3
            )
              break
          }

          if (changed < 3) return stamp
        }

        baseline = data
      }
    } catch {
      // Without a readable patch, require the entire displayed JPEG to remain unchanged.
      baseline = undefined
    }

    stamp = {}

    return stamp
  }
}

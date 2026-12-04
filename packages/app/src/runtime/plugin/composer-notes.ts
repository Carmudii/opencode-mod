import type { Composer } from "@opencode/plugin/gui"
import type { Accessor } from "solid-js"
import { resolveBlobUrl } from "@/runtime/persistence/drafts"
import type { ComposerState } from "@/composer/state"

export function createComposerNotes(
  draft: Pick<ComposerState, "ready" | "capture">,
  isChild: Accessor<boolean>,
): Composer["notes"] {
  return (origin) => {
    if (isChild() || !draft.ready()) return []

    return draft
      .capture()
      .context.items()
      .flatMap((item) => {
        if (item.type !== "note" || item.origin !== origin) return []

        const { type, commentID, label, title, subtitle, subject, href, comment, image } = item

        const imagePreview = image ? () => resolveBlobUrl(image.blob).catch(() => undefined) : undefined

        return [{ type, origin, commentID, label, title, subtitle, subject, href, comment, imagePreview }]
      })
  }
}

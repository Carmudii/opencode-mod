import { Schema } from "effect"
import { Plugin, Store } from "@opencode/plugin/gui"
import en from "./i18n/en"

export default Plugin.define({
  stores: {
    background: Store.global(Schema.Struct({ enabled: Schema.Boolean, delay: Schema.Number }), {
      enabled: true,
      delay: 5,
    }),
  },
  i18n: { en },
})

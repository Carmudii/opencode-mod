import { Schema } from "effect"
import { Extension, Store } from "../sdk"
import { PersistentTerminals } from "../terminal/contract"
import en from "./i18n/en"

export default Extension.define({
  id: "activity",
  uses: { terminals: PersistentTerminals },
  stores: {
    background: Store.global(Schema.Struct({ enabled: Schema.Boolean, delay: Schema.Number }), {
      enabled: true,
      delay: 5,
    }),
  },
  i18n: { en },
})

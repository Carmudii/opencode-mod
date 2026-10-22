import { createContext, onCleanup, onMount, Show, useContext, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"

type Registration = {
  active: () => boolean
  register: () => void
  unregister: () => void
}

type TitlebarRightSlot = {
  createRegistration: () => Registration
  mount: () => HTMLElement | undefined
  setMount: (mount: HTMLElement) => void
  occupied: () => boolean
}

const TitlebarRightContext = createContext<TitlebarRightSlot>()

const TitlebarSessionContext = createContext<TitlebarRightSlot>()

export function TitlebarRightProvider(props: ParentProps) {
  return (
    <TitlebarRightContext.Provider value={createTitlebarRightSlot()}>
      <TitlebarSessionContext.Provider value={createTitlebarRightSlot()}>
        {props.children}
      </TitlebarSessionContext.Provider>
    </TitlebarRightContext.Provider>
  )
}

export function createTitlebarRightSlot(): TitlebarRightSlot {
  const [store, setStore] = createStore<{ mount?: HTMLElement; registrations: symbol[] }>({ registrations: [] })

  return {
    mount: () => store.mount,
    setMount: (mount) => setStore("mount", mount),
    occupied: () => store.registrations.length > 0,
    createRegistration() {
      const id = Symbol()

      return {
        active: () => store.registrations.at(-1) === id,
        register: () => setStore("registrations", (items) => [...items, id]),
        unregister: () => setStore("registrations", (items) => items.filter((item) => item !== id)),
      }
    },
  }
}

export function TitlebarSessionMount(props: ParentProps) {
  const slot = useContext(TitlebarSessionContext)

  if (!slot) throw new Error("TitlebarSessionMount must be used within TitlebarRightProvider")

  return (
    <div ref={slot.setMount} class="flex min-w-0 flex-1 items-center">
      <Show when={!slot.occupied()}>{props.children}</Show>
    </div>
  )
}

export function TitlebarSession(props: ParentProps) {
  const slot = useContext(TitlebarSessionContext)

  if (!slot) throw new Error("TitlebarSession must be used within TitlebarRightProvider")
  const registration = slot.createRegistration()
  onMount(() => {
    registration.register()
    onCleanup(registration.unregister)
  })

  return (
    <Show when={registration.active() && slot.mount()} keyed>
      {(mount) => (
        <Portal mount={mount} ref={(element) => (element.className = "min-w-0 flex-1")}>
          {props.children}
        </Portal>
      )}
    </Show>
  )
}

export function TitlebarRightMount(props: { vertical?: boolean }) {
  const slot = useTitlebarRightSlot()

  return (
    <div
      ref={slot.setMount}
      id="opencode-titlebar-right"
      class={props.vertical ? "flex w-full shrink-0 flex-col" : "flex shrink-0 items-center justify-end gap-0"}
    />
  )
}

export function TitlebarRight(props: ParentProps) {
  const slot = useTitlebarRightSlot()
  const registration = slot.createRegistration()
  onMount(() => {
    registration.register()
    onCleanup(registration.unregister)
  })

  return (
    <Show when={registration.active() && slot.mount()} keyed>
      {(mount) => <Portal mount={mount}>{props.children}</Portal>}
    </Show>
  )
}

function useTitlebarRightSlot() {
  const slot = useContext(TitlebarRightContext)

  if (!slot) throw new Error("TitlebarRight must be used within TitlebarRightProvider")

  return slot
}

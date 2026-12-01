export function SimulatorLoading(props: { kind: "tree" | "properties"; label: string }) {
  return (
    <div class="sim-loading" data-sim-loading={props.kind} role="status">
      <span class="sim-loading-label">{props.label}</span>
      <div class="sim-loading-rows" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
    </div>
  )
}

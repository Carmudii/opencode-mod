import { expect, type Locator } from "@playwright/test"

export const changedScreen = "The simulator screen changed. Repeat the gesture on the current frame."

export async function expectSimulatorError(scope: Locator, message: string) {
  const toast = scope.page().locator(".toast-v2--error").filter({ hasText: message })
  await expect(toast).toBeVisible()
  await expect(scope.getByRole("alert")).toHaveCount(0)
  await expect(scope.getByText(message)).toHaveCount(0)

  return toast
}

export async function dismissSimulatorError(toast: Locator) {
  await toast.getByRole("button", { name: "Dismiss", exact: true }).click()
  await expect(toast).toHaveCount(0)
}

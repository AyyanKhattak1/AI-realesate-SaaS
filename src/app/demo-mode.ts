/** Development always uses the deterministic preview; production follows the explicit demo flag. */
export function selectLiveDemoMode(nodeEnv: string | undefined, demoModeEnabled: boolean): boolean {
  return nodeEnv === 'development' ? false : demoModeEnabled;
}

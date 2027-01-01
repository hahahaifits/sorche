/**
 * Bootstrap Contract (v1.7)
 *
 * Two supported layout modes via `bootstrap.layout_mode`:
 *  - `default_v1.7`: clean repo root with SOrche state under `.sorche/`;
 *  - `custom_layout`: dogfooding `project-sorche` (for example `sorche_dir`
 *    equals `workspace`).
 *
 * Never hardcode `.sorche/` or `workspace/`: resolve `brief_dir` and
 * `sorche_dir` from `flow.json` (`bootstrap` block). The bootstrap gate stays
 * `=BLK` until required user signoff is recorded; after signoff, keys listed
 * in `freeze_after_signoff` are frozen.
 */

export type LayoutMode = 'default_v1.7' | 'custom_layout';

export interface BootstrapConfig {
  layout_mode: LayoutMode;
  /** Brief directory path relative to project root, e.g. `docs/brief`. */
  brief_dir: string;
  /** SOrche state directory relative to project root, e.g. `workspace` or `.sorche`. */
  sorche_dir: string;
  /** When true, `runBootstrapGate` remains `=BLK` until `approveBootstrap`. */
  require_user_signoff: boolean;
  /** Config keys frozen after signoff, e.g. `module_groups`, `sandbox`, `frozen_public_api`. */
  freeze_after_signoff: string[];
}

export interface BootstrapResult {
  ok: boolean;
  status: '=BLK' | 'READY';
  /** Paths created by `scaffoldRepoLayout` (relative to project root). */
  createdPaths: string[];
  issues: string[];
}

/** Create the selected v1.7 layout under `projectRoot` from `flow.json` config. */
export function scaffoldRepoLayout(
  _projectRoot: string,
  _config: BootstrapConfig,
): Promise<BootstrapResult> {
  throw new Error('bootstrapper: not implemented');
}

/**
 * Validate bootstrap readiness and return `=BLK` while user signoff is still
 * required, otherwise `READY`. Does not bypass frozen config keys.
 */
export function runBootstrapGate(
  _projectRoot: string,
  _config: BootstrapConfig,
): Promise<BootstrapResult> {
  throw new Error('bootstrapper: not implemented');
}

/** Record user signoff and freeze the configured `freeze_after_signoff` keys. */
export function approveBootstrap(
  _projectRoot: string,
  _signoffBy: string,
): Promise<void> {
  throw new Error('bootstrapper: not implemented');
}

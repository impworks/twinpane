// Test runner configuration for @vscode/test-cli ("npm test").
// Tests run with Mocha inside a real VS Code extension host, so the vscode API is real.
// Run one area only: npx vscode-test --label <label>
import { defineConfig } from '@vscode/test-cli';
import * as os from 'os';
import * as path from 'path';

const areas = ['core', 'zip', 'tar', 'cli', 'manager', 'fs', 'panel', 'remote'];

export default defineConfig(
    areas.map(label => ({
        label,
        files: `out/test/${label}/**/*.test.js`,
        version: 'stable',
        // Own profile per area, so areas can run in parallel without sharing state
        launchArgs: [
            '--disable-extensions',
            '--disable-workspace-trust',
            `--user-data-dir=${path.join(os.tmpdir(), 'twin-pane-test', label)}`,
        ],
        mocha: { ui: 'bdd', timeout: 20000 },
    })),
);

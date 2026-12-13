import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const SYSTEM_CHROME_PATH =
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export default defineConfig({
    fullyParallel: false,
    reporter: 'list',
    testDir: './e2e',
    timeout: 30000,
    use: {
        browserName: 'chromium',
        headless: true,
        launchOptions: existsSync(SYSTEM_CHROME_PATH)
            ? { executablePath: SYSTEM_CHROME_PATH }
            : undefined,
        viewport: { height: 720, width: 1280 }
    }
});

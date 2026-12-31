import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  hasGoogleLogin,
  hasLoginFor,
  resolveGoogleLogin,
  resetLoginCache,
} from '../src/providers/login-auth.js';
import { createProvider } from '../src/providers/factory.js';

describe('Google OAuth login & Code Assist routing', () => {
  it('detects ~/.gemini/oauth_creds.json and routes google models to GoogleCodeAssistProvider when no API key is set', async () => {
    const prevHome = process.env.HOME;
    const prevAuraHome = process.env.AURA_HOME;
    const prevGoogleKey = process.env.GOOGLE_API_KEY;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-google-login-'));

    try {
      process.env.HOME = tmp;
      process.env.AURA_HOME = path.join(tmp, '.aura');
      delete process.env.GOOGLE_API_KEY;
      delete process.env.GEMINI_API_KEY;
      resetLoginCache();

      assert.equal(hasGoogleLogin(), false);
      assert.equal(hasLoginFor('google'), false);

      const geminiDir = path.join(tmp, '.gemini');
      fs.mkdirSync(geminiDir, { recursive: true });
      fs.writeFileSync(
        path.join(geminiDir, 'oauth_creds.json'),
        JSON.stringify({
          access_token: 'ya29.test-token',
          refresh_token: '1//test-refresh',
          expiry_date: Date.now() + 3600_000,
        }),
      );
      fs.writeFileSync(
        path.join(geminiDir, 'projects.json'),
        JSON.stringify({ projects: { [process.cwd()]: 'test-proj-123' } }),
      );

      assert.equal(hasGoogleLogin(), true);
      assert.equal(hasLoginFor('google'), true);

      const login = await resolveGoogleLogin();
      assert.equal(login?.accessToken, 'ya29.test-token');
      assert.equal(login?.projectId, 'test-proj-123');

      const provider = createProvider({ model: 'gemini-3.5-flash' });
      assert.equal(provider.name, 'Google (OAuth)');
    } finally {
      resetLoginCache();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevAuraHome === undefined) delete process.env.AURA_HOME;
      else process.env.AURA_HOME = prevAuraHome;
      if (prevGoogleKey !== undefined) process.env.GOOGLE_API_KEY = prevGoogleKey;
      if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

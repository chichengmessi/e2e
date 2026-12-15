import { describe, expect, it } from 'vitest';
import { web, type WebAppOptions } from '../../src/index.ts';
import { grantedPermissions, grantPermissions } from '../../src/permissions.ts';

describe('web() and the target app', () => {
  it('needs app.url on the target, and refuses the fields of an installed device app', () => {
    expect(() => web({ app: { url: 'http://localhost:3000' } })).not.toThrow();
    expect(() => web()).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('needs app.url') }),
    );
    for (const key of ['bundleId', 'appPath', 'launchArguments', 'linkBase'] as const) {
      expect(() => web({ app: { url: 'http://localhost:3000', [key]: key === 'launchArguments' ? ['-x'] : 'x' } })).toThrowError(
        expect.objectContaining({ message: `declares app.${key}, which describes an installed device app; a web() target opens app.url` }),
      );
    }
  });

  it('takes credentials and permissions, and refuses any other', () => {
    const app = { url: 'http://localhost:3000', basicAuth: { username: 'user', password: '<withheld>' }, permissions: 'all' as const };
    expect(() => web({ app })).not.toThrow();
    expect(() => web({ app: { url: 'http://localhost:3000', permisions: 'all' } as WebAppOptions })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^app has unknown key "permisions".*did you mean "permissions"/) }),
    );
  });

  it.each([
    { username: '', password: 'password' },
    { username: 'invalid:name', password: 'password' },
    { username: 'name', password: '' },
    { username: 'name', password: { name: 'ref' } },
  ])('rejects invalid Basic credentials without echoing them', (basicAuth) => {
    expect(() => web({ app: { url: 'https://shop.test', basicAuth } as WebAppOptions })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^app\.basicAuth\.(username|password) must/) }),
    );
  });

  it('opens a file app in a browser it launches itself and with no credentials to scope', () => {
    const url = 'file:///tmp/site/index.html';
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(message) });
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      expect(() => web({ app: { url }, browser })).not.toThrow();
    }
    expect(() => web({ app: { url, basicAuth: { username: 'name', password: 'password' } } })).toThrow(/HTTP origin/);
    const hosted = { name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://localhost:9222' }), release: async () => undefined };
    expect(() => web({ app: { url }, browser: hosted })).toThrowError(
      refused('opens a file app.url, which browser provider "hosted" cannot read'),
    );
    expect(() => web({ app: { url }, connect: { cdpEndpoint: () => 'ws://localhost:9222' } })).toThrowError(
      refused('web({ connect }) attaches to a browser that may run on another machine'),
    );
    expect(() => web({ app: { url }, headers: { 'x-preview': 'synthetic' } })).toThrowError(
      refused("web({ headers }) always goes to the app's origin, which a file does not have"),
    );
    expect(() => web({ app: { url: 'file:8443/report' }, browser: hosted, headers: { 'x-preview': 'synthetic' } })).not.toThrow();
  });

  it('takes the permissions its browser grants, and grants only', () => {
    const url = 'http://localhost:3000';
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message });
    expect(() => web({ app: { url, permissions: { 'clipboard-read': 'grant', 'clipboard-write': 'grant' } } })).not.toThrow();
    expect(() => web({ app: { url, permissions: { 'clipboard-read': 'grant' } }, browser: 'webkit' })).not.toThrow();
    expect(() => web({ app: { url, permissions: { 'clipboard-read': 'grant' } }, browser: 'firefox' })).toThrowError(
      refused(expect.stringContaining('app.permissions on firefox has unknown key "clipboard-read"')),
    );
    expect(() => web({ app: { url, permissions: { 'clipboard-wirte': 'grant' } } })).toThrowError(
      refused(expect.stringContaining('did you mean "clipboard-write"')),
    );
    for (const permissions of [['camera'], 'some', null]) {
      expect(() => web({ app: { url, permissions: permissions as WebAppOptions['permissions'] } })).toThrowError(
        refused("app.permissions must be 'all' or an object of permission name to grant, deny, or reset"),
      );
    }
    expect(() => web({ app: { url, permissions: { camera: 'allow' as never } } })).toThrowError(
      refused('app.permissions.camera must be grant, deny, or reset, got "allow"'),
    );
    // An entry a config leaves undefined is no permission at all.
    expect(() => web({ app: { url, permissions: { camera: 'grant', microphone: undefined } } })).not.toThrow();
    expect(grantedPermissions('chromium', { camera: 'grant', microphone: undefined })).toEqual(['camera']);
    for (const state of ['deny', 'reset'] as const) {
      expect(() => web({ app: { url, permissions: { camera: state as never } } })).toThrowError(
        refused(`app.permissions.camera is ${state}, but a web() target only grants; leave the permission out instead`),
      );
    }
  });

  it('takes \'all\' on every browser, granting each permission that browser grants', () => {
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      expect(() => web({ app: { url: 'http://localhost:3000', permissions: 'all' }, browser })).not.toThrow();
    }
    expect(grantedPermissions('firefox', 'all')).toEqual(['geolocation', 'local-network-access', 'notifications', 'persistent-storage', 'push', 'screen-wake-lock']);
    expect(grantedPermissions('chromium', 'all')).toContain('clipboard-read');
    expect(grantedPermissions('webkit', { camera: 'grant' })).toEqual(['camera']);
    expect(grantedPermissions('webkit', undefined)).toEqual([]);
  });

  it("leaves out, for 'all' only, a permission an older browser refuses as unknown, and grants the rest", async () => {
    /**
     * A context on a browser that knows every type but `localNetworkAccess`, the way Chrome 134 answers over
     * CDP. Like Playwright's, it adds the names to the context's grants before it sends them, so a refused
     * name stays until the grants are cleared.
     */
    const olderChrome = () => {
      let held: string[] = [];
      const sent: string[][] = [];
      return {
        sent,
        async grantPermissions(names: string[]) {
          held = [...new Set([...held, ...names])];
          if (held.includes('local-network-access')) throw new Error('browserContext.grantPermissions: Unknown permission type: localNetworkAccess');
          sent.push(held);
        },
        async clearPermissions() {
          held = [];
        },
      };
    };
    const all = grantedPermissions('chromium', 'all');
    const context = olderChrome();
    await grantPermissions(context, all, true);
    expect(context.sent).toEqual([all.filter((name) => name !== 'local-network-access')]);
    // A named grant keeps the browser's refusal: the user can leave the name out.
    await expect(grantPermissions(olderChrome(), ['geolocation', 'local-network-access'], false)).rejects.toThrow('Unknown permission type: localNetworkAccess');
    // Any other failure is not an unknown name to skip.
    const broken = { grantPermissions: async () => { throw new Error('Target page, context or browser has been closed'); }, clearPermissions: async () => {} };
    await expect(grantPermissions(broken, all, true)).rejects.toThrow('has been closed');
  });
});

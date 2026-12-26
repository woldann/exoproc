import { describe, expect, test } from 'bun:test';
import { AddressAccessMap } from 'exoproc-utils';

describe('AddressAccessMap', () => {
  test('tracks global entries accessible by every PID and never revokes them per-PID', () => {
    const map = new AddressAccessMap<{ note: string }>();
    map.grantGlobal('ntdll!ret', 0x7ff8_0000_0001n, { note: 'C3' });

    expect(map.canAccessAddress('ntdll!ret', 0x7ff8_0000_0001n, 100)).toBe(
      true,
    );
    expect(map.canAccessAddress('ntdll!ret', 0x7ff8_0000_0001n, 999)).toBe(
      true,
    );
    expect(map.find('ntdll!ret', 42)?.meta?.note).toBe('C3');

    expect(map.revoke('ntdll!ret', 0x7ff8_0000_0001n, 100)).toBe(false);
    expect(map.revokePid(100)).toEqual([]);
    expect(map.canAccessAddress('ntdll!ret', 0x7ff8_0000_0001n, 100)).toBe(
      true,
    );

    // Explicit global revoke (no pid) deletes it.
    expect(map.revoke('ntdll!ret', 0x7ff8_0000_0001n)).toBe(true);
    expect(map.find('ntdll!ret', 100)).toBeUndefined();
  });

  test('isolates private PID entries and supports multi-PID shared regions', () => {
    const map = new AddressAccessMap();
    map.grant('thunk:io', 0x2000_0000n, 100);
    map.grant('shm:ring', 0x3000_0000n, [10, 100]);
    map.grant('shm:ring', 0x3000_0000n, 200); // merges into existing entry

    expect(map.find('thunk:io', 100)?.address).toBe(0x2000_0000n);
    expect(map.find('thunk:io', 200)).toBeUndefined();
    expect(map.listAccessibleBy(100).map((e) => e.key)).toEqual([
      'thunk:io',
      'shm:ring',
    ]);
    expect(map.listAccessibleBy(200).map((e) => e.key)).toEqual(['shm:ring']);

    // Predicate filtering (e.g. rel32 reach)
    expect(
      map.find('thunk:io', 100, (e) => e.address > 0x2500_0000n),
    ).toBeUndefined();
    expect(
      map.find('thunk:io', 100, (e) => e.address === 0x2000_0000n)?.address,
    ).toBe(0x2000_0000n);

    // revokePid(100) orphans thunk:io but keeps shm:ring alive for PIDs 10 & 200.
    const orphaned = map.revokePid(100);
    expect(orphaned.map((e) => e.key)).toEqual(['thunk:io']);
    expect(map.find('thunk:io', 100)).toBeUndefined();
    expect(map.find('shm:ring', 200)?.address).toBe(0x3000_0000n);
  });

  test('shares module-scoped DLL gadgets only with PIDs where that DLL is loaded (fail-closed)', () => {
    const map = new AddressAccessMap();
    map.grantModule('gadget:ret:user32', 0x7ff8_5555_0001n, 'User32.DLL');

    // notepad (pid 500) has user32.dll loaded; ping (pid 600) does not; pid 700 is unknown.
    map.setProcessModules(500, ['ntdll.dll', 'kernel32.dll', 'user32.dll']);
    map.setProcessModules(600, ['ntdll.dll', 'kernel32.dll']);

    expect(map.find('gadget:ret:user32', 500)?.address).toBe(0x7ff8_5555_0001n);
    expect(map.find('gadget:ret:user32', 600)).toBeUndefined();
    expect(map.find('gadget:ret:user32', 700)).toBeUndefined(); // fail-closed!

    // Dynamically loading user32.dll into pid 600 makes the gadget immediately reusable.
    map.addProcessModule(600, 'user32.dll');
    expect(map.find('gadget:ret:user32', 600)?.address).toBe(0x7ff8_5555_0001n);

    // Exiting pid 500 clears its loaded module cache without deleting the module entry.
    map.revokePid(500);
    expect(map.hasProcessModule(500, 'user32.dll')).toBe(false);
    expect(map.find('gadget:ret:user32', 500)).toBeUndefined();
    expect(map.find('gadget:ret:user32', 600)?.address).toBe(0x7ff8_5555_0001n);
  });
});

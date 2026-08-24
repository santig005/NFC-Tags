/**
 * The one file that knows Health Connect exists as a platform.
 *
 * Everything above it talks to `HealthSink` in [health.ts](health.ts) and runs in
 * Node. This is the seam, and it is thin on purpose: it converts arguments and
 * hands them to `HealthConnectModule`, and it is the only place a missing native
 * module has to be survivable rather than an exception on a screen.
 *
 * The module can be absent for a reason that is not a bug: a build made before
 * the plugin registered the package, or a JS bundle running against an older
 * installed APK. Reporting that as "unavailable" is the same answer as a phone
 * without Health Connect, which is exactly the right amount of difference to a
 * mirror.
 */

import { NativeModules } from 'react-native';
import type { HealthAvailability, HealthSink } from './health';

interface NativeHealth {
  status(): Promise<string>;
  hasPermission(): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  writeHydration(clientRecordId: string, millilitres: number, atMillis: number): Promise<boolean>;
  deleteHydration(clientRecordId: string): Promise<boolean>;
}

/** Matches `HealthConnectModule.NAME`. A mismatch reads as a phone without it. */
const MODULE = 'NfcTagsHealth';

function native(): NativeHealth | null {
  const module = (NativeModules as Record<string, unknown>)[MODULE];
  return (module as NativeHealth | undefined) ?? null;
}

export function healthConnect(): HealthSink {
  return {
    async status(): Promise<HealthAvailability> {
      const module = native();
      if (module === null) return 'unavailable';

      const answer = await module.status();
      return answer === 'available' || answer === 'update_required' ? answer : 'unavailable';
    },

    async hasPermission(): Promise<boolean> {
      const module = native();
      return module === null ? false : module.hasPermission();
    },

    async requestPermission(): Promise<boolean> {
      const module = native();
      return module === null ? false : module.requestPermission();
    },

    async writeHydration(clientRecordId: string, millilitres: number, at: number): Promise<void> {
      const module = native();
      // Throwing rather than returning: `mirror` counts a write that did not
      // happen, and a silent no-op would be counted as one that did.
      if (module === null) throw new Error('Health Connect is not available on this build.');

      await module.writeHydration(clientRecordId, millilitres, at);
    },

    async removeHydration(clientRecordId: string): Promise<void> {
      const module = native();
      if (module === null) throw new Error('Health Connect is not available on this build.');

      await module.deleteHydration(clientRecordId);
    },
  };
}

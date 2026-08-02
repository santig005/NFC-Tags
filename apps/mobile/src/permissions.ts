/**
 * Asking for the one permission the tap cannot ask for itself.
 *
 * `TapActivity` is invisible and finishes in milliseconds; it has nowhere to put
 * a dialog and nobody to show it to. So the app asks when it is opened, which is
 * the only moment there is a screen and a person looking at it.
 *
 * Refusal is survivable and deliberately so: the tap is already on disk before
 * any of this is attempted, so what is lost is the confirmation, not the record.
 */

import { PermissionsAndroid, Platform } from 'react-native';

export async function ensureNotificationPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;

  // Runtime notification permission only exists from API 33. Below it, posting
  // is granted at install and the constant is not there to ask about.
  const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
  if (!permission) return true;

  try {
    if (await PermissionsAndroid.check(permission)) return true;
    return (await PermissionsAndroid.request(permission)) === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

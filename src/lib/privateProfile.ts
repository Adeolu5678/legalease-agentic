export type DateFormatOption =
  | 'YYYY-MM-DD'
  | 'MM/DD/YYYY'
  | 'DD/MM/YYYY'
  | 'DD MMM YYYY';

export interface PrivateProfile {
  fullName: string;
  email: string;
  phone: string;
  address: string;
  company: string;
  title: string;
  signatureDataUrl: string | null;
  dateFormat: DateFormatOption;
}

export const PRIVATE_PROFILE_STORAGE_KEY = 'legalease_private_profile';
export const LEGACY_SIGNATURE_STORAGE_KEY = 'legalease_signature_png';

export const DEFAULT_PRIVATE_PROFILE: PrivateProfile = {
  fullName: '',
  email: '',
  phone: '',
  address: '',
  company: '',
  title: '',
  signatureDataUrl: null,
  dateFormat: 'YYYY-MM-DD'
};

export const DATE_FORMAT_OPTIONS: Array<{
  value: DateFormatOption;
  label: string;
}> = [
  { value: 'YYYY-MM-DD', label: 'YYYY-MM-DD (2026-11-29)' },
  { value: 'MM/DD/YYYY', label: 'MM/DD/YYYY (11/29/2026)' },
  { value: 'DD/MM/YYYY', label: 'DD/MM/YYYY (29/11/2026)' },
  { value: 'DD MMM YYYY', label: 'DD MMM YYYY (29 Nov 2026)' }
];

const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
];

export function formatDateWithPreference(
  date: Date,
  format: DateFormatOption
): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');

  switch (format) {
    case 'MM/DD/YYYY':
      return `${month}/${day}/${year}`;
    case 'DD/MM/YYYY':
      return `${day}/${month}/${year}`;
    case 'DD MMM YYYY':
      return `${day} ${MONTHS_SHORT[date.getMonth()]} ${year}`;
    case 'YYYY-MM-DD':
    default:
      return `${year}-${month}-${day}`;
  }
}

export function loadPrivateProfile(): PrivateProfile {
  if (typeof window === 'undefined') {
    return { ...DEFAULT_PRIVATE_PROFILE };
  }

  try {
    const raw = window.localStorage.getItem(PRIVATE_PROFILE_STORAGE_KEY);
    const legacySig = window.localStorage.getItem(LEGACY_SIGNATURE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PrivateProfile>;
      return {
        ...DEFAULT_PRIVATE_PROFILE,
        ...parsed,
        signatureDataUrl: parsed.signatureDataUrl ?? legacySig ?? null,
        dateFormat: parsed.dateFormat || 'YYYY-MM-DD'
      };
    }
    if (legacySig) {
      return {
        ...DEFAULT_PRIVATE_PROFILE,
        signatureDataUrl: legacySig
      };
    }
  } catch {
    // Ignore storage/parse errors
  }

  return { ...DEFAULT_PRIVATE_PROFILE };
}

export function savePrivateProfile(
  profile: PrivateProfile,
  options?: { broadcastToExtension?: boolean }
): void {
  if (typeof window === 'undefined') return;

  try {
    window.localStorage.setItem(
      PRIVATE_PROFILE_STORAGE_KEY,
      JSON.stringify(profile)
    );
    if (profile.signatureDataUrl) {
      window.localStorage.setItem(
        LEGACY_SIGNATURE_STORAGE_KEY,
        profile.signatureDataUrl
      );
    } else {
      window.localStorage.removeItem(LEGACY_SIGNATURE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }

  if (options?.broadcastToExtension !== false) {
    try {
      window.postMessage(
        {
          type: 'LEGALEASE_SAVE_PROFILE_FROM_WEB',
          profile
        },
        '*'
      );
    } catch {
      // Ignore postMessage errors
    }
  }
}

export function requestExtensionProfileSync(): void {
  if (typeof window === 'undefined') return;
  try {
    window.postMessage({ type: 'LEGALEASE_SYNC_PROFILE_REQUEST' }, '*');
  } catch {
    // Ignore postMessage errors
  }
}

export const PROFILE_LOCK_STORAGE_KEY = 'legalease_profile_lock';

export interface ProfileLockState {
  pinHash?: string;
  credentialId?: string;
}

export function loadProfileLock(): ProfileLockState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PROFILE_LOCK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ProfileLockState;
    if (!parsed.pinHash && !parsed.credentialId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function hasProfileLock(): boolean {
  return loadProfileLock() !== null;
}

export async function hashProfilePin(pin: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(pin)
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function verifyProfilePin(pin: string): Promise<boolean> {
  const lock = loadProfileLock();
  if (!lock?.pinHash) return false;
  const enteredHash = await hashProfilePin(pin.trim());
  return enteredHash === lock.pinHash;
}

export async function verifyProfilePasskey(): Promise<boolean> {
  const lock = loadProfileLock();
  if (
    !lock?.credentialId ||
    typeof window === 'undefined' ||
    !window.PublicKeyCredential ||
    !navigator.credentials?.get
  ) {
    return false;
  }
  try {
    const rawId = Uint8Array.from(atob(lock.credentialId), (c) =>
      c.charCodeAt(0)
    );
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ id: rawId, type: 'public-key' }],
        userVerification: 'preferred',
        timeout: 60000
      }
    });
    return Boolean(assertion);
  } catch {
    return false;
  }
}

export async function setupProfileLock(
  pin: string,
  enablePasskey: boolean
): Promise<{ ok: boolean; passkeyEnabled: boolean; error?: string }> {
  if (typeof window === 'undefined') {
    return { ok: false, passkeyEnabled: false, error: 'Browser required' };
  }
  const trimmed = pin.trim();
  if (trimmed.length < 4) {
    return {
      ok: false,
      passkeyEnabled: false,
      error: 'PIN / Password must be at least 4 characters.'
    };
  }

  const pinHash = await hashProfilePin(trimmed);
  let credentialId: string | undefined;

  if (
    enablePasskey &&
    window.PublicKeyCredential &&
    navigator.credentials?.create
  ) {
    try {
      const cred = (await navigator.credentials.create({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          rp: { name: 'LegalEase Private Profile' },
          user: {
            id: crypto.getRandomValues(new Uint8Array(16)),
            name: 'legalease-user',
            displayName: 'LegalEase User'
          },
          pubKeyCredParams: [
            { alg: -7, type: 'public-key' },
            { alg: -257, type: 'public-key' }
          ],
          authenticatorSelection: {
            authenticatorAttachment: 'platform',
            userVerification: 'preferred'
          },
          timeout: 60000
        }
      })) as PublicKeyCredential | null;
      if (cred?.rawId) {
        credentialId = btoa(
          String.fromCharCode(...new Uint8Array(cred.rawId))
        );
      }
    } catch {
      // Passkey registration optional; PIN still saved
    }
  }

  const nextLock: ProfileLockState = credentialId
    ? { pinHash, credentialId }
    : { pinHash };
  window.localStorage.setItem(
    PROFILE_LOCK_STORAGE_KEY,
    JSON.stringify(nextLock)
  );
  try {
    window.postMessage(
      { type: 'LEGALEASE_SAVE_LOCK_FROM_WEB', lock: nextLock },
      '*'
    );
  } catch {
    // Ignore postMessage errors
  }
  return { ok: true, passkeyEnabled: Boolean(credentialId) };
}

export function saveProfileLockFromSync(lock: ProfileLockState | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (lock && (lock.pinHash || lock.credentialId)) {
      window.localStorage.setItem(
        PROFILE_LOCK_STORAGE_KEY,
        JSON.stringify(lock)
      );
    } else {
      window.localStorage.removeItem(PROFILE_LOCK_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function clearProfileLock(): void {
  if (typeof window === 'undefined') return;
  window.localStorage.removeItem(PROFILE_LOCK_STORAGE_KEY);
  try {
    window.postMessage(
      { type: 'LEGALEASE_SAVE_LOCK_FROM_WEB', lock: null },
      '*'
    );
  } catch {
    // Ignore postMessage errors
  }
}

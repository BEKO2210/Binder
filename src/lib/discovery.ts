import * as Location from 'expo-location';

import { recordBetaEvent } from './beta';
import { mapDiscoveryPreferences, type DiscoveryPreferencesRow } from './discoveryPreferences';
import { activeFilterCount, parseStoredFilters } from './attributeFilters';
import { SIGNED_URL_SECONDS } from './signedUrlLifetime';
import { supabase } from './supabase';
import type { DiscoveryPreferenceValues } from '../components/DiscoveryPreferences';
import { discoveryVisibility, type DiscoveryVisibility } from './discoveryVisibility';
import { parseModerationStatus } from './media';

/**
 * How many attribute fields the person is filtering on.
 *
 * The header line can honestly say "18–45 within 50 km" and still describe a
 * deck that is far narrower, because ten more filters may be set out of
 * sight. This is what makes that visible.
 */
export async function loadAttributeFilterCount(): Promise<number> {
  const { data: userData } = await supabase.auth.getUser();
  const uid = userData.user?.id;
  if (!uid) return 0;
  const { data, error } = await supabase.from('user_preferences').select('attribute_filters').eq('user_id', uid).single();
  if (error) return 0;
  return activeFilterCount(parseStoredFilters(data.attribute_filters));
}

export async function loadDiscoveryPreferences(): Promise<DiscoveryPreferenceValues> {
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  const uid = userData.user?.id;
  if (!uid) throw new Error('Authentication required.');
  const { data, error } = await supabase
    .from('user_preferences')
    .select('interested_in,min_age,max_age,max_distance_km')
    .eq('user_id', uid)
    .single();
  if (error) throw error;
  return mapDiscoveryPreferences(data as DiscoveryPreferencesRow);
}

export type DiscoveryProfile = {
  id: string;
  name: string;
  age: number;
  distanceKm: number;
  bio: string;
  tags: string[];
  photoUrl: string;
  photoUrls: string[];
};

export type DecisionResult = {
  targetUserId: string;
  decision: 'bind' | 'pass';
  matched: boolean;
  matchId: string | null;
  matchCreated: boolean;
};

/** How old a stored position may be before discovery insists on a fresh one. */
export const LAST_KNOWN_POSITION_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Whether asking for the location again can still show the system dialog.
 *
 * Android stops showing it after the second refusal. A button that only asks
 * again then does nothing at all, and the person is stuck on the permission
 * screen; the way out is the app's page in the system settings.
 */
export async function canAskForLocationAgain(): Promise<boolean> {
  const permission = await Location.getForegroundPermissionsAsync();
  return permission.canAskAgain;
}

// onLateFix: called once a position that arrived after the deck was already
// built has been stored. A brand-new account has no position on the server at
// all, so its first deck is built from nothing and comes back empty; this is
// the moment to build it again.
export async function refreshDiscoveryLocation(onLateFix?: () => void): Promise<boolean> {
  const permission = await Location.requestForegroundPermissionsAsync();
  if (permission.status !== 'granted') {
    return false;
  }

  // A fix the phone already has beats a fix it has to go and get. Asking for a
  // fresh position indoors took longer than the screen's own deadline on both
  // test phones — the deck said "Binder hat zu lange gebraucht" before it had
  // ever loaded, twice in a row on a freshly installed app. Discovery is a
  // radius in kilometres; a position from the last quarter of an hour is
  // exactly as good for that, and it arrives at once.
  const recent = await Location.getLastKnownPositionAsync({ maxAge: LAST_KNOWN_POSITION_MAX_AGE_MS });
  if (recent) {
    await writeDiscoveryLocation(recent);
    return true;
  }

  // Nothing stored: ask the phone for a fix, but do not make the deck wait for
  // one. A cold GPS fix indoors can take minutes, and the server usually still
  // has the position from the last session — which is what the deck is built
  // from anyway. The fresh fix is written when it arrives. Onboarding does not
  // send a position, so a first session has none on the server: the caller
  // rebuilds the deck through onLateFix once the fix is stored.
  void Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced })
    .then((position) => writeDiscoveryLocation(position))
    .then(() => onLateFix?.())
    .catch(() => undefined);
  return true;
}

async function writeDiscoveryLocation(position: Location.LocationObject): Promise<void> {
  const { error } = await supabase.rpc('set_my_location', {
    latitude: position.coords.latitude,
    longitude: position.coords.longitude,
  });
  if (error) throw error;
}

// withoutAttributeFilters: count as if no attribute filters were set. Without
// it the server applies the stored ones, so the "standard" count that decides
// whether filters are to blame was narrowed by those very filters.
export async function countDiscoveryCandidates(values: DiscoveryPreferenceValues, withoutAttributeFilters = false): Promise<number> {
  const { data, error } = await supabase.rpc('count_discovery_candidates', {
    p_interested_in: values.interestedIn,
    p_min_age: values.minAge,
    p_max_age: values.maxAge,
    p_distance_km: values.distance,
    ...(withoutAttributeFilters ? { p_attribute_filters: {} } : {}),
  });
  if (error) throw error;
  return typeof data === 'number' ? data : 0;
}

export async function fetchDiscoveryBatch(limit = 20): Promise<DiscoveryProfile[]> {
  const startedAt = Date.now();
  try {
    const { data, error } = await supabase.rpc('get_discovery_batch', { p_limit: limit });
    if (error) throw error;

    const candidates = data ?? [];
    const candidateIds = candidates.map((candidate) => candidate.target_user_id);
    const { data: galleryRows, error: galleryError } = candidateIds.length > 0
      ? await supabase
        .from('profile_media')
        .select('user_id,storage_path,position')
        .in('user_id', candidateIds)
        .eq('moderation_status', 'approved')
        .order('position', { ascending: true })
      : { data: [], error: null };
    // A failed gallery query is an error, not a candidate with one photo:
    // swallowing it made a broken read look like a thin profile.
    if (galleryError) throw galleryError;

    const galleryPaths = new Map<string, string[]>();
    for (const row of galleryRows ?? []) {
      const paths = galleryPaths.get(row.user_id) ?? [];
      paths.push(row.storage_path);
      galleryPaths.set(row.user_id, paths);
    }

    const profiles = await Promise.all(
      candidates.map(async (candidate) => {
        const paths = galleryPaths.get(candidate.target_user_id) ?? [candidate.primary_photo_path];
        const signedPhotos = await Promise.all(paths.map(async (path) => {
          const { data: signed, error: signedError } = await supabase.storage
            .from('profile-media')
            .createSignedUrl(path, SIGNED_URL_SECONDS);

          if (signedError) return null;
          return signed.signedUrl;
        }));
        const photoUrls = signedPhotos.filter((url): url is string => Boolean(url));
        if (photoUrls.length === 0) {
          const { data: signed, error: signedError } = await supabase.storage
            .from('profile-media')
            .createSignedUrl(candidate.primary_photo_path, SIGNED_URL_SECONDS);
          if (signedError) throw signedError;
          photoUrls.push(signed.signedUrl);
        }
        const primaryPhotoUrl = photoUrls[0];
        if (!primaryPhotoUrl) throw new Error('Discovery profile did not return a usable photo.');

        return {
          id: candidate.target_user_id,
          name: candidate.first_name,
          age: candidate.age,
          distanceKm: candidate.distance_km,
          bio: candidate.bio,
          tags: candidate.interests,
          photoUrl: primaryPhotoUrl,
          photoUrls,
        } satisfies DiscoveryProfile;
      }),
    );

    void recordBetaEvent('discovery_load', 'discover', {
      durationMs: Date.now() - startedAt,
      value: profiles.length,
      outcome: profiles.length === 0 ? 'empty' : 'ok',
    });
    return profiles;
  } catch (error) {
    void recordBetaEvent('discovery_load', 'discover', { durationMs: Date.now() - startedAt, outcome: 'error' });
    throw error;
  }
}

export async function recordDecision(
  targetUserId: string,
  decision: 'bind' | 'pass',
): Promise<DecisionResult> {
  const { data, error } = await supabase.rpc('record_decision', {
    p_target_user_id: targetUserId,
    p_decision: decision,
  });

  if (error) throw error;
  const result = data?.[0];
  if (!result) throw new Error('Decision did not return a server result.');

  return {
    targetUserId: result.target_user_id,
    decision: result.decision as 'bind' | 'pass',
    matched: result.matched,
    matchId: result.match_id,
    matchCreated: result.match_created,
  };
}

/**
 * Whether the viewer's own first photo lets them into anybody's deck — read
 * the way the server decides it, without signing any photo URLs.
 */
export async function loadMyDiscoveryVisibility(): Promise<DiscoveryVisibility> {
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  const uid = userData.user?.id;
  if (!uid) throw new Error('Authentication required.');
  const { data, error } = await supabase.from('profile_media').select('position,moderation_status').eq('user_id', uid);
  if (error) throw error;
  return discoveryVisibility((data ?? []).map((row) => ({ position: row.position, moderationStatus: parseModerationStatus(row.moderation_status) })));
}

/**
 * Takes back the viewer's own pass on one person, if it is recent enough.
 * True when the server removed it; false when there was nothing to take back
 * (too old, already gone, or never a pass).
 */
export async function undoPass(targetUserId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('undo_my_pass', { p_target_user_id: targetUserId });
  if (error) throw error;
  return data === true;
}

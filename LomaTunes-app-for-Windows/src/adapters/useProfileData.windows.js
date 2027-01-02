// Windows copy of the shared profile data hook (Metro adapter contract).
import { useState, useEffect, useCallback } from 'react';
import { useFocusEffect } from '@react-navigation/native';

import {
  getCurrentUser
} from '../../../LomaTunes-app-for-Android/src/services/userService';
import { getMostPlayed, getHistory } from '../../../LomaTunes-app-for-Android/src/services/musicService';
import * as YtDlpBridge from '../../../LomaTunes-app-for-Android/src/native/YtDlpBridge';

/**
 * Profile data state and logic: local user, statistics, runtime
 * (InnerTube/Python) and opening the Google login. Renders nothing.
 */
export default function useProfileData(navigation) {
  const [user, setUser] = useState(null);
  const [stats, setStats] = useState({
    totalPlays: 0,
    mostPlayedCount: 0,
    historyCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [runtimeInfo, setRuntimeInfo] = useState(null);

  // Safe local-processing diagnostics (no credentials/URLs): shows
  // whether the InnerTube/Python provider is active in the build and the real runtime versions.
  useEffect(() => {
    let active = true;
    YtDlpBridge.getPythonStatus().then((result) => {
      if (active) setRuntimeInfo(result);
    }).catch(() => {
      if (active) setRuntimeInfo(null);
    });
    return () => { active = false; };
  }, []);

  // Load user data
  const loadUserData = useCallback(async () => {
    try {
      setLoading(true);

      const currentUser = await getCurrentUser();
      setUser(currentUser);

      // Load statistics
      if (currentUser.uid) {
        const [mostPlayed, history] = await Promise.all([
          getMostPlayed(currentUser.uid),
          getHistory(currentUser.uid),
        ]);

        setStats({
          totalPlays: mostPlayed.tracks.reduce((sum, t) => sum + t.count, 0),
          mostPlayedCount: mostPlayed.count,
          historyCount: history.count,
        });
      }
    } catch (err) {
      console.error('Erro ao carregar perfil:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  // Reload whenever the screen gains focus: covers returning from the
  // Google login screen, without depending on the tab remounting.
  useFocusEffect(
    useCallback(() => {
      loadUserData();
    }, [loadUserData])
  );

  // The login screen is now its own Stack route. "Log In" navigates
  // to it; the user returns to Profile after finishing or cancelling.
  const openLogin = () => {
    navigation.navigate('Auth');
  };

  return {
    user,
    stats,
    loading,
    runtimeInfo,
    openLogin,
    loadUserData,
  };
}

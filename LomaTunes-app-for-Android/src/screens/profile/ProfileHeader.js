import React, { useCallback, useEffect, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import {
  View,
  Text,
  Image,
} from 'react-native';

import styles from './Profile.styles';
import { youtubeAuthStatus } from '../../native/YtDlpBridge';
import { onYouTubeAccountChange } from '../../services/youtubeAccountService';
import { updateActiveProfileIdentity } from '../../services/profileService';

/**
 * Profile avatar, name, email and usage statistics.
 */
export default function ProfileHeader({ user, stats }) {
  const [ytAccount, setYtAccount] = useState(null);
  const refreshYtAccount = useCallback(() => {
    youtubeAuthStatus().then((account) => {
      setYtAccount(account);
      // Snapshot name/photo into the local profile so the
      // "Quem está ouvindo?" picker shows them for every profile.
      if (account?.signedIn) {
        updateActiveProfileIdentity({
          name: account.accountName,
          avatarUrl: account.avatarUrl,
        }).catch(() => {});
      }
    }).catch(() => {});
  }, []);
  useEffect(() => {
    refreshYtAccount();
    // Login/logout happen on a screen above this one while it stays
    // mounted; update the avatar/name as soon as they change.
    return onYouTubeAccountChange((account) => {
      if (account?.signedIn && (account.avatarUrl || account.accountName)) setYtAccount(account);
      else refreshYtAccount();
    });
  }, [refreshYtAccount]);
  useFocusEffect(useCallback(() => { refreshYtAccount(); }, [refreshYtAccount]));
  // Connected Google/YouTube identity wins: Davi asked for the
  // account photo/name here, and a LomaTunes (Firebase) profile with
  // its own name/photo was shadowing it so neither ever changed.
  const photoURL = (ytAccount?.signedIn ? ytAccount?.avatarUrl : '') || user?.photoURL || '';
  const displayName = (ytAccount?.signedIn ? ytAccount?.accountName : '') || user?.displayName || 'Usuário';
  return (
    <>
      {/* Avatar and Name */}
      <View style={styles.header}>
        {photoURL ? (
          <Image source={{ uri: photoURL }} style={styles.avatar} />
        ) : (
          <View style={styles.avatarPlaceholder}>
            <Text style={styles.avatarText}>
              {displayName.charAt(0).toUpperCase()}
            </Text>
          </View>
        )}
        <Text style={styles.name}>{displayName}</Text>
        <Text style={styles.email}>{user?.email || 'Anônimo'}</Text>
      </View>

      {/* Statistics */}
      <View style={styles.statsContainer}>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.totalPlays}</Text>
          <Text style={styles.statLabel}>Reproduções</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.mostPlayedCount}</Text>
          <Text style={styles.statLabel}>Mais Tocadas</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statNumber}>{stats.historyCount}</Text>
          <Text style={styles.statLabel}>No Histórico</Text>
        </View>
      </View>
    </>
  );
}

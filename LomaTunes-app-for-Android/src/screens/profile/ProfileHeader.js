import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  Image,
} from 'react-native';

import styles from './Profile.styles';
import { youtubeAuthStatus } from '../../native/YtDlpBridge';

/**
 * Profile avatar, name, email and usage statistics.
 */
export default function ProfileHeader({ user, stats }) {
  const [ytAccount, setYtAccount] = useState(null);
  useEffect(() => { youtubeAuthStatus().then(setYtAccount).catch(() => {}); }, []);
  const photoURL = user?.photoURL || ytAccount?.avatarUrl || '';
  const displayName = user?.displayName || ytAccount?.accountName || 'Usuário';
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

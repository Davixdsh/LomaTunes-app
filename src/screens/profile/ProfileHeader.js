import React from 'react';
import {
  View,
  Text,
  Image,
} from 'react-native';

import styles from './Profile.styles';

/**
 * Avatar, nome, e-mail e estatísticas de uso do Perfil.
 */
export default function ProfileHeader({ user, stats }) {
  return (
    <>
      {/* Avatar e Nome */}
      <View style={styles.header}>
        {user?.photoURL ? (
          <Image source={{ uri: user.photoURL }} style={styles.avatar} />
        ) : (
          <View style={styles.avatarPlaceholder}>
            <Text style={styles.avatarText}>
              {(user?.displayName || 'U').charAt(0).toUpperCase()}
            </Text>
          </View>
        )}
        <Text style={styles.name}>{user?.displayName || 'Usuário'}</Text>
        <Text style={styles.email}>{user?.email || 'Anônimo'}</Text>
      </View>

      {/* Estatísticas */}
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

# Firebase e serviços do app

O LomaTunes abre no modo visitante. O código de busca e extração do YouTube é executado no Android. Playlists, histórico, músicas mais tocadas, login e sincronização de escolhas usam o Firebase. As letras consultam o LRCLIB.

## Usar um projeto Firebase próprio

1. Crie ou escolha um projeto no [Firebase Console](https://console.firebase.google.com/). Em **Authentication → Sign-in method**, ative **Anônimo** para visitantes e **E-mail/senha** se quiser usar o login do Perfil.
2. Crie o banco **Cloud Firestore** e registre um app Web no projeto.
3. Use a configuração Web do console para copiar [`app/.env.example`](../app/.env.example) como `app/.env.local`, preenchendo todos os campos `EXPO_PUBLIC_FIREBASE_*`. Esses valores são a configuração pública de cliente. A autorização de acesso aos dados é feita pelas regras.
4. Use [`firestore.rules`](../app/firebase/firestore.rules) como conjunto completo para um banco dedicado à caixa. Em um projeto compartilhado, integre os blocos às regras existentes e preserve as regras de outros apps. As coleções privadas usam o UID autenticado, e o catálogo `MusicKnowledge` é compartilhado entre sessões autenticadas.
5. Publique as regras no Console ou use o Firebase CLI a partir de `app/`, informando o ID do seu projeto:

```sh
firebase deploy --only firestore:rules --project SEU_PROJETO
```

[`app/firebase.json`](../app/firebase.json) aponta o CLI para o arquivo de regras. Preserve o conteúdo ativo do seu projeto antes de publicar mudanças. Consulte a [documentação de regras do Firestore](https://firebase.google.com/docs/firestore/security/get-started).

`EXPO_PUBLIC_API_URL` é opcional para substituir o endpoint do fallback remoto usado pelo app. O modo Android consulta o catálogo musical localmente. A resolução de clipes pode recorrer à busca no YouTube normal pelo módulo Android quando o catálogo remoto não tem resultado utilizável.

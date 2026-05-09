const { Client, GatewayIntentBits, REST, Routes, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { joinVoiceChannel, getVoiceConnection, createAudioPlayer, createAudioResource, AudioPlayerStatus, NoSubscriberBehavior } = require('@discordjs/voice');
const http = require('http');
const playdl = require('play-dl');

// FFMPEG (Obrigatório para nuvem)
process.env.FFMPEG_PATH = require('ffmpeg-static');

// FIREBASE
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDocs, getDoc, collection } = require('firebase/firestore');
const { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword } = require('firebase/auth');

const app = initializeApp({
  apiKey: process.env.FIREBASE_API_KEY,
  authDomain: process.env.FIREBASE_AUTH_DOMAIN,
  projectId: process.env.FIREBASE_PROJECT_ID,
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.FIREBASE_APP_ID
});
const db = getFirestore(app);
const auth = getAuth(app); 

// SERVIDOR WEB (Evita que o Render hiberne)
http.createServer((req, res) => { res.writeHead(200); res.end('Online'); }).listen(process.env.PORT || 3000);

const TOKEN = process.env.TOKEN; 
const serverQueues = new Map();
const client = new Client({ intents:[ GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates ] });

// LISTA DE COMANDOS
const commands =[
    { name: 'entrar', description: 'Entrar na call.' },
    { name: 'sair', description: 'Sair da call.' },
    { name: 'pular', description: 'Pular música.' },
    { name: 'criarconta', description: 'Criar conta no banco de dados.' },
    { name: 'logar', description: 'Entrar na conta do Firebase.' },
    { name: 'logout', description: 'Sair da conta.' },
    { name: 'importplaylist', description: 'Importar playlist via link.' },
    { name: 'criarplaylist', description: 'Salvar músicas manualmente.', options:[
        { name: 'm1', description: 'Link 1', type: 3, required: true },
        { name: 'm2', description: 'Link 2', type: 3, required: false },
        { name: 'm3', description: 'Link 3', type: 3, required: false }
    ]},
    { name: 'reproplaylist', description: 'Tocar sua playlist salva.' }
];

// CHECAR SE O USUÁRIO FEZ LOGIN
async function checkLogin(uid) {
    const d = await getDoc(doc(db, 'sessoes', uid));
    return d.exists();
}

// SISTEMA DE FILA E PLAYER
async function playNext(gId, ch) {
    const sq = serverQueues.get(gId);
    if (!sq || sq.queue.length === 0) {
        if (sq) sq.playing = false;
        return ch.send('⏹️ A playlist acabou!');
    }
    sq.playing = true;
    const sName = sq.queue.shift();
    try {
        const sr = await playdl.search(sName, { limit: 1 });
        if (!sr || !sr.length) { ch.send(`❌ Nao achei: ${sName}`); return playNext(gId, ch); }
        const r = createAudioResource((await playdl.stream(sr[0].url)).stream, { inputType: sr[0].type });
        sq.player.play(r);
        ch.send(`▶️ Tocando: **${sr[0].title}**`);
    } catch (e) { ch.send(`❌ Erro: ${e.message}`); playNext(gId, ch); }
}

client.once('ready', async () => {
    console.log(`✅ Logado como ${client.user.tag}`);
    try { await new REST({version:'10'}).setToken(TOKEN).put(Routes.applicationCommands(client.user.id),{body:commands}); } catch(e){}
    try {
        (await getDocs(collection(db, 'voiceChannels'))).forEach(d => {
            const dt = d.data(), g = client.guilds.cache.get(dt.guildId);
            if (g) {
                const c = g.channels.cache.get(dt.channelId);
                if (c) joinVoiceChannel({ channelId: c.id, guildId: g.id, adapterCreator: g.voiceAdapterCreator });
            }
        });
    } catch(e){}
});

client.on('interactionCreate', async i => {
    
    // --- 1. COMANDOS ---
    if (i.isChatInputCommand()) {
        const c = i.commandName, u = i.user.id, gId = i.guild.id;
        
        if (c === 'entrar') {
            const vc = i.member.voice.channel;
            if (!vc) return i.reply({ content: '❌ Entre numa call de voz!', ephemeral: true });
            joinVoiceChannel({ channelId: vc.id, guildId: vc.guild.id, adapterCreator: vc.guild.voiceAdapterCreator });
            await setDoc(doc(db, 'voiceChannels', vc.guild.id), { guildId: vc.guild.id, channelId: vc.id });
            return i.reply(`🎤 Entrei na call!`);
        }
        if (c === 'sair') {
            const conn = getVoiceConnection(gId);
            if (conn) conn.destroy();
            serverQueues.delete(gId);
            await deleteDoc(doc(db, 'voiceChannels', gId));
            return i.reply('👋 Saí da call!');
        }
        if (c === 'pular') {
            const sq = serverQueues.get(gId);
            if (!sq || !sq.playing) return i.reply({ content: '❌ Nada tocando!', ephemeral: true });
            sq.player.stop(); 
            return i.reply('⏭️ Pulando...');
        }
        if (c === 'criarconta') {
            const b = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('b_cc').setLabel('Criar Conta').setStyle(ButtonStyle.Success));
            return i.reply({ content: 'Clique no botão abaixo para se cadastrar:', components:[b], ephemeral: true });
        }
        if (c === 'logar') {
            const b = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('b_lg').setLabel('Fazer Login').setStyle(ButtonStyle.Primary));
            return i.reply({ content: 'Clique no botão abaixo para entrar:', components: [b], ephemeral: true });
        }
        if (c === 'logout') {
            await deleteDoc(doc(db, 'sessoes', u));
            return i.reply({ content: '👋 Você foi deslogado!', ephemeral: true });
        }
        
        // Bloqueio para comandos que exigem login
        if (['criarplaylist', 'importplaylist', 'reproplaylist'].includes(c) && !(await checkLogin(u))) {
            return i.reply({ content: '❌ Use /logar primeiro para acessar as playlists!', ephemeral: true });
        }

        if (c === 'criarplaylist') {
            const m =[i.options.getString('m1'), i.options.getString('m2'), i.options.getString('m3')].filter(x=>x);
            await setDoc(doc(db, 'playlists', u), { musicas: m }, { merge: true });
            return i.reply({ content: '✅ Suas músicas foram salvas na playlist!', ephemeral: true });
        }
        if (c === 'importplaylist') {
            const b1 = new ButtonBuilder().setCustomId('i_yt').setLabel('YouTube').setEmoji('🔴').setStyle(ButtonStyle.Danger); 
            const b2 = new ButtonBuilder().setCustomId('i_sp').setLabel('Spotify').setEmoji('🟢').setStyle(ButtonStyle.Success);
            const b3 = new ButtonBuilder().setCustomId('i_dz').setLabel('Deezer').setEmoji('🟣').setStyle(ButtonStyle.Primary); 
            const b4 = new ButtonBuilder().setCustomId('i_sc').setLabel('SoundCloud').setEmoji('⚪').setStyle(ButtonStyle.Secondary); 
            return i.reply({ content: '🎧 De onde quer importar a Playlist?', components:[new ActionRowBuilder().addComponents(b1,b2,b3,b4)], ephemeral: true });
        }
        if (c === 'reproplaylist') {
            const conn = getVoiceConnection(gId);
            if (!conn) return i.reply({ content: '❌ Peça para eu /entrar na call primeiro!', ephemeral: true });
            await i.reply('🔍 Buscando suas músicas...');
            try {
                const pd = await getDoc(doc(db, 'playlists', u));
                if (!pd.exists() || !pd.data().musicas) return i.editReply('❌ Você não tem músicas salvas.');
                const m = pd.data().musicas;
                let sq = serverQueues.get(gId);
                
                if (!sq) {
                    const pl = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
                    sq = { player: pl, queue: [...m], playing: false };
                    serverQueues.set(gId, sq);
                    conn.subscribe(pl);
                    pl.on(AudioPlayerStatus.Idle, () => playNext(gId, i.channel));
                    pl.on('error', () => playNext(gId, i.channel));
                    await i.editReply(`▶️ Começando a tocar ${m.length} músicas!`);
                    playNext(gId, i.channel);
                } else {
                    sq.queue.push(...m);
                    await i.editReply(`➕ Adicionadas ${m.length} músicas na fila!`);
                    if (!sq.playing) playNext(gId, i.channel);
                }
            } catch(e) { i.editReply('❌ Erro no banco de dados.'); }
        }
    }

    // --- 2. BOTÕES ---
    if (i.isButton()) {
        const id = i.customId;
        if (id === 'b_cc' || id === 'b_lg') {
            const m = new ModalBuilder().setCustomId(id === 'b_lg' ? 'm_lg' : 'm_cc').setTitle(id === 'b_lg' ? 'Login' : 'Criar Conta');
            m.addComponents(
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('e').setLabel('Email').setStyle(TextInputStyle.Short).setRequired(true)),
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('s').setLabel('Senha').setStyle(TextInputStyle.Short).setRequired(true))
            );
            return i.showModal(m);
        }
        if (id.startsWith('i_')) {
            const plat = id.split('_')[1];
            const m = new ModalBuilder().setCustomId(`m_i`).setTitle(`Importar Link`);
            m.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('l').setLabel('Link (Lembre-se: deve ser Público!)').setStyle(TextInputStyle.Short).setRequired(true)));
            return i.showModal(m);
        }
    }

    // --- 3. FORMULÁRIOS (CAIXINHAS) ---
    if (i.isModalSubmit()) {
        const id = i.customId;
        
        // Criar conta / Logar
        if (id === 'm_cc' || id === 'm_lg') {
            const e = i.fields.getTextInputValue('e'), s = i.fields.getTextInputValue('s');
            await i.reply({ content: '⏳ Processando dados...', ephemeral: true });
            try {
                if (id === 'm_cc') {
                    await createUserWithEmailAndPassword(auth, e, s);
                    return i.editReply('✅ Conta criada com sucesso! Use /logar para entrar.');
                } else {
                    await signInWithEmailAndPassword(auth, e, s);
                    await setDoc(doc(db, 'sessoes', i.user.id), { email: e, logado: true });
                    return i.editReply(`✅ Logado perfeitamente como: ${e}`);
                }
            } catch(er) { return i.editReply(`❌ Ocorreu um erro: ${er.message}`); }
        }
        
        // Receber Link da Playlist e Atualizar Array no Firebase
        if (id === 'm_i') {
            const linkRecebido = i.fields.getTextInputValue('l');
            await i.reply({ content: `⏳ Importando e salvando a playlist...`, ephemeral: true });
            try {
                const docRef = doc(db, 'playlists', i.user.id);
                const pDoc = await getDoc(docRef);
                
                // Se a pessoa já tiver playlists, puxa o array dela. Se não tiver, cria um Array vazio[].
                let arrayMusicas = (pDoc.exists() && pDoc.data().musicas) ? pDoc.data().musicas :

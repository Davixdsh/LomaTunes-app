const { REST, Routes } = require('discord.js');

const rest = new REST({ version: '10' }).setToken('SEU_TOKEN');

(async () => {
  try {
    console.log('Removendo comandos...');

    // REMOVE TODOS OS COMANDOS GLOBAIS
    await rest.put(
      Routes.applicationCommands('ID_DO_CLIENTE_DO_BOT'),
      { body: [] }
    );

    console.log('Todos os comandos globais foram removidos.');
  } catch (error) {
    console.error(error);
  }
})();

'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(process.argv[2] || process.cwd());
const deps = process.env.LOMA_TEST_DEPS || path.join(root, 'tests/node_modules');
process.env.LOMA_TEST_DEPS = deps;
const { harness } = require(path.join(root, 'tests/regression.cjs'));
const React = require(path.join(deps, 'react'));
const renderer = require(path.join(deps, 'react-test-renderer'));
const { act } = renderer;
const app = harness();
const rn = app.mocks['react-native'];
const calls = [];
const pending = [];
rn.NativeModules.LomaKioskWifi = {
    status: async () => ({ managed: true, locked: true, wifi: false, internet: false }),
    connect: (...args) => {
        calls.push(args);
        return new Promise(resolve => pending.push(resolve));
    },
};
const Screen = app.load('src/screens/KioskWifiScreen.js').default;

(async () => {
    let tree;
    await act(async () => { tree = renderer.create(React.createElement(Screen)); });
    const button = label => tree.root.findAllByType('TouchableOpacity').find(node =>
        node.findAllByType('Text').some(text => text.props.children === label));
    const input = label => tree.root.findAllByType('TextInput').find(node => node.props.accessibilityLabel === label);
    assert.equal(button('Conectar').props.disabled, true);

    await act(async () => { input('Nome da rede Wi-Fi').props.onChangeText('Rede João'); });
    await act(async () => { input('Senha do Wi-Fi').props.onChangeText('senha1234'); });
    const submit = button('Conectar').props.onPress;
    let request;
    act(() => { request = submit(); submit(); });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['Rede João', 'senha1234', 'wpa2', false]);
    await act(async () => { pending.shift()(); await request; });
    assert.equal(input('Senha do Wi-Fi').props.value, '');

    await act(async () => { button('Aberta').props.onPress(); button('Rede oculta').props.onPress(); });
    assert.equal(input('Senha do Wi-Fi'), undefined);
    act(() => { request = button('Conectar').props.onPress(); });
    assert.deepEqual(calls[1], ['Rede João', '', 'open', true]);
    await act(async () => { pending.shift()(); await request; });

    act(() => tree.unmount());
    console.log('Wi-Fi do quiosque: formulário, proteção contra envio duplo e redes abertas/ocultas conferidos.');
})().catch(error => { console.error(error); process.exitCode = 1; });

# Recuperação dos builds — auditoria e evidências

> Registro histórico da era MSIX. A distribuição atual é o instalador
> EXE unpackaged (`installer/LomaTunes.iss`); ver README.

Auditoria de 2026-12-14 sobre os logs completos das 14 runs Windows
(`49352507963`–`49370560625`, branch temporária `ci/windows-fase5`) e da
run Android do PR #5 (`49351939041`). Nenhum build novo foi disparado
antes desta matriz.

## Matriz de causas (Windows)

| ID | Problema | Evidência | Causa | Correção |
|---|---|---|---|---|
| W01 | SDK/toolset | `MSB8036` SDK 22621 ausente; `MSB8020` v143 UWP ausente (runs 1–2) | Runner `windows-2025-vs2026` só tem SDK 10.0.26100.0 e MSVC v145; AsyncStorage 2.2.0/screens pediam 22621/v143 | AsyncStorage 3.1.1 exato + patch (Fabric/v145/SDK 26100); app/wapproj fixados em SDK 26100; screens fora do autolink Windows (old-arch/UWP, rejeita `RnwNewArch=true`) |
| W02 | IDL/MIDL | `MIDL2025` mudando de forma nas runs 3, 6, 7, 8 | **Falta de `/restore` NuGet**: sem restore, targets CppWinRT/WinAppSDK não carregam e o `.idl` cai no MIDL clássico | `msbuild /restore` obrigatório no workflow |
| W03 | Codegen da lib | `unknown command 'codegen-windows'` (runs 4–5) | Target interno do AsyncStorage; `RunCodegenWindows=false` dentro de `<Choose UseFabric>` avaliado cedo demais | Patch: `RunCodegenWindows=false` incondicional + `UseFabric=true` em `ExperimentalFeatures.props` |
| W04 | WinAppSDK transitivo | Erro de verificação listando 9 pacotes (run 9) | Projeto-biblioteca AsyncStorage não referencia os transitivos do Windows App SDK 1.8 | `WindowsAppSDKVerifyTransitiveDependencies=false` **só no projeto da biblioteca** (patch), não global |
| W05 | C++ Etapas 3–4 | 66 erros (run 10) → 6 (run 11) → 0 (run 12) | Namespace do codegen `::LomaTunesWindows`, `IAsyncOperation<std::string>` inválido, pch, headers HTTP sem acessores tipados, `GetSurface` × `Microsoft.UI.Composition` | Correções nativas incorporadas; superfície de vídeo segue **stub documentado** (interop pendente) |
| W06 | Link Debug | `LNK1104 python312_d.lib` (runs 12–13) | CPython oficial é Release-only; `pyconfig.h` 3.12 autolinka a lib debug com `_DEBUG`. `Py_NO_LINK_LIB` só existe no 3.14+ | Esconder `_DEBUG` ao incluir `Python.h` (mistura CRT Debug do app × `python312.dll` Release — validar em runtime) |
| W07 | Workflow mascara | Testes 19/20 com etapa verde; upload com quota "success" | `npm test` + bundle no mesmo passo (exit do bundle); `continue-on-error` silencioso | Passos separados com `$LASTEXITCODE`; upload com aviso `::warning::` + summary; runner pinado `windows-2025-vs2026`; dispatch manual por alvo |
| W08 | Autolink não commitado | Provider vazio no repo; diff só no log do CI | Gerado nunca commitado de volta | Arquivos gerados (sln/provider/targets com AsyncStorage) commitados |
| W09 | Headers HTTP | Teste exigia `HttpRangeHeaderValue` inexistente | WinRT `HttpHeaders` não tem acessores tipados Range/ContentRange | Contrato real: `TryAppendWithoutValidation` (preserva User-Agent/Referer/custom), parse manual de `Content-Range`, 403/410 → URL expirada; teste atualizado |

Provado nas runs 1–13: npm ci, React único, CPython 3.12.10 embeddable +
headers/`python312.lib` oficiais + deps/.pyd, codegen (3 specs, sem diff),
autolink, bundle Metro, AsyncStorage DLL e todo o C++ do app até o link.
Não provado: link Debug, Release, MSIX, bundle no pacote, Hermes, janela,
streams reais, superfície de vídeo, SMTC.

## Android (PR #5)

Run `49351939041`: Gradle `BUILD SUCCESSFUL` (14m1s), assinatura e
`apksigner verify` OK; **única falha foi o upload**:
`Artifact storage quota has been hit` (cota da conta, recálculo 6–12h;
zero artefatos no repo na auditoria). Não é falha de compilação.
Correções no workflow do PR: concurrency por PR, filtro `paths`,
retenção 14→3 dias, `compression-level: 0`, upload desacoplado com aviso
visível, cache Gradle, actions atualizadas.

## Política de tentativas

Máximo de **3 tentativas reais por alvo** (Windows Debug, Windows
Release, Android APK), contadores independentes. Cancelada não conta;
falha só de upload não conta como compilação. Workflow Windows é
dispatch manual com alvo (`debug`/`release`/`msix`/`all`) para não
queimar tentativas em push.

| Alvo | Tentativas | Resultado |
|---|---|---|
| Windows Debug x64 | — | aguardando primeira tentativa pós-correções |
| Windows Release x64 | — | — |
| Android APK | — | compilação+assinatura já provadas na run 49351939041 |
| MSIX | — | após Release |

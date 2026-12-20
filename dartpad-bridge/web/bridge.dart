import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:dartpad/dartpad.dart';
import 'package:web/web.dart' as web;

@JS('Object.keys')
external JSArray<JSString> _objectKeys(JSObject obj);

@JS('dartPadBridge')
external set _dartPadBridge(JSObject value);

DartPadSdk? _sdk;
DartPad? _dartpad;
Workspace? _workspace;
Sandbox? _sandbox;
LanguageServer? _languageServer;
StreamSubscription<Object?>? _lspSub;
Future<void>? _initFuture;
String? _lastPubspec;

Map<String, String> _jsObjectToMap(JSObject obj) {
  final result = <String, String>{};
  final keys = _objectKeys(obj).toDart;
  for (final jsKey in keys) {
    final key = jsKey.toDart;
    final val = obj.getProperty(jsKey);
    if (val != null && val.isA<JSString>()) {
      result[key] = (val as JSString).toDart;
    }
  }
  return result;
}

Future<void> _ensureInitialized(String assetBase) async {
  if (_workspace != null) return;
  if (_initFuture != null) {
    await _initFuture;
    return;
  }

  final completer = Completer<void>();
  _initFuture = completer.future;

  try {
    final sdk = DartPadSdk(assetBaseUrl: Uri.base.resolve(assetBase));
    final dartpad = await sdk.dedicatedWorker();
    final ws = await dartpad.createWorkspace();

    _sdk = sdk;
    _dartpad = dartpad;
    _workspace = ws;
    completer.complete();
  } catch (e, st) {
    _initFuture = null;
    completer.completeError(e, st);
    rethrow;
  }
}

Future<void> _syncFiles(Map<String, String> files) async {
  final ws = _workspace;
  if (ws == null) {
    throw StateError('DartPad bridge is not initialized. Call init() first.');
  }
  for (final entry in files.entries) {
    await ws.writeFileFromText(entry.key, entry.value);
  }
  final pubspec = files['pubspec.yaml'];
  if (pubspec != null && pubspec != _lastPubspec) {
    await ws.pub(command: 'get');
    _lastPubspec = pubspec;
  }
}

Future<JSBoolean> _init([JSString? assetBase]) async {
  await _ensureInitialized(assetBase?.toDart ?? './flutter_sdk');
  return true.toJS;
}

Future<JSBoolean> _writeFiles(JSObject files) async {
  await _syncFiles(_jsObjectToMap(files));
  return true.toJS;
}

Future<JSBoolean> _pubGet() async {
  final ws = _workspace;
  if (ws == null) {
    throw StateError('DartPad bridge is not initialized. Call init() first.');
  }
  await ws.pub(command: 'get');
  return true.toJS;
}

Future<JSBoolean> _mountSandbox(
  web.HTMLElement container, [
  JSFunction? onConsole,
]) async {
  final sdk = _sdk;
  final ws = _workspace;
  if (sdk == null || ws == null) {
    throw StateError('DartPad bridge is not initialized. Call init() first.');
  }

  container.textContent = '';
  final iframe = await sdk.createSandboxedIframe(container);
  final sandbox = await ws.connectSandboxedIframe(iframe.port);
  sandbox.console.listen((msg) {
    if (onConsole != null) {
      onConsole.callAsFunction(null, msg.level.name.toJS, msg.message.toJS);
    } else {
      web.console.log('[${msg.level.name}] ${msg.message}'.toJS);
    }
  });
  _sandbox = sandbox;
  return true.toJS;
}

Future<JSBoolean> _run(JSObject files, [JSString? entrypoint]) async {
  await _syncFiles(_jsObjectToMap(files));
  final sandbox = _sandbox;
  if (sandbox == null) {
    throw StateError(
      'Sandbox is not mounted. Call mountSandbox(container) first.',
    );
  }
  await sandbox.run(entrypoint?.toDart ?? 'lib/main.dart', mode: 'flutter');
  return true.toJS;
}

Future<JSBoolean> _hotReload([JSObject? files]) async {
  if (files != null) {
    await _syncFiles(_jsObjectToMap(files));
  }
  final sandbox = _sandbox;
  if (sandbox == null) {
    throw StateError('Sandbox is not mounted.');
  }
  await sandbox.hotReload();
  return true.toJS;
}

Future<JSBoolean> _hotRestart([JSObject? files]) async {
  if (files != null) {
    await _syncFiles(_jsObjectToMap(files));
  }
  final sandbox = _sandbox;
  if (sandbox == null) {
    throw StateError('Sandbox is not mounted.');
  }
  await sandbox.hotRestart();
  return true.toJS;
}

Future<JSString> _startLsp(JSFunction onMessage) async {
  final ws = _workspace;
  if (ws == null) {
    throw StateError('DartPad bridge is not initialized. Call init() first.');
  }
  if (_languageServer == null) {
    final ls = await ws.startLanguageServer();
    _languageServer = ls;
    _lspSub = ls.languageServerChannel.stream.listen((msg) {
      try {
        onMessage.callAsFunction(null, jsonEncode(msg).toJS);
      } catch (e) {
        web.console.error('LSP onMessage callback error: $e'.toJS);
      }
    });
  }
  return ws.workspaceFolder.toJS;
}

void _sendLsp(JSString jsonMessage) {
  final ls = _languageServer;
  if (ls == null) {
    return;
  }
  final decoded = jsonDecode(jsonMessage.toDart);
  ls.languageServerChannel.sink.add(decoded);
}

void main() {
  final bridge = JSObject();
  bridge['isReady'] = (() => (_workspace != null).toJS).toJS;
  bridge['getWorkspaceFolder'] =
      (() => (_workspace?.workspaceFolder ?? '').toJS).toJS;
  bridge['init'] = (([JSString? assetBase]) => _init(assetBase).toJS).toJS;
  bridge['writeFiles'] = ((JSObject files) => _writeFiles(files).toJS).toJS;
  bridge['pubGet'] = (() => _pubGet().toJS).toJS;
  bridge['mountSandbox'] =
      ((web.HTMLElement container, [JSFunction? onConsole]) =>
              _mountSandbox(container, onConsole).toJS)
          .toJS;
  bridge['run'] =
      ((JSObject files, [JSString? entrypoint]) =>
              _run(files, entrypoint).toJS)
          .toJS;
  bridge['hotReload'] =
      (([JSObject? files]) => _hotReload(files).toJS).toJS;
  bridge['hotRestart'] =
      (([JSObject? files]) => _hotRestart(files).toJS).toJS;
  bridge['startLsp'] =
      ((JSFunction onMessage) => _startLsp(onMessage).toJS).toJS;
  bridge['sendLsp'] = ((JSString jsonMessage) => _sendLsp(jsonMessage)).toJS;

  _dartPadBridge = bridge;
}

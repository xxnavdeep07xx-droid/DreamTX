import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';

import '../theme.dart';

/// Pair sheet — "use your own AI" UX: ask the server for a time-boxed pairing
/// code + URL (24 h by default), add it as a custom connector in the AI
/// client's settings, then watch the deck update live over the deck DO
/// WebSocket (with version catch-up).
///
/// The pairing response also carries a per-deck **access key**: the server
/// deliberately does not let a bare deck id read or rewrite a deck over its
/// sync surface, so every /decks/<id>/init|op/state call and the WebSocket
/// carry this key. Re-pairing mints a fresh one (the old stops working);
/// "Revoke pairing" kills the MCP URL immediately.
///
/// Hardened contract: every network wait is bounded (a dead server surfaces
/// as a visible error within seconds, never as a stuck "pairing…" state),
/// the HttpClient and WebSocket are always released, every setState after an
/// await is dispose-guarded, and a mid-flight dispose closes whatever was
/// in flight instead of leaking it. Pairing is fully independent of the
/// offline startup path: it only ever touches this sheet's own state.
class PairSheet extends StatefulWidget {
  const PairSheet({super.key, required this.deck, this.onDeckUpdate});

  final Map<String, dynamic> deck;

  /// Receives deck payloads pushed by the AI over the WebSocket (update /
  /// snapshot / reset) so the edits appear LIVE on the canvas behind this
  /// sheet instead of only moving the status label.
  final void Function(Map<String, dynamic> deck)? onDeckUpdate;

  @override
  State<PairSheet> createState() => _PairSheetState();
}

class _PairSheetState extends State<PairSheet> {
  static const _httpTimeout = Duration(seconds: 10);

  /// The project's live deployment. Pre-filled in the editable field; users
  /// can replace it with their own Worker URL.
  static const _kDefaultServerUrl =
      'https://dreamtx-worker.xx-navdeep07-xx.workers.dev';
  static const _wsTimeout = Duration(seconds: 15);

  String? _serverUrl;
  Map<String, dynamic>? _pairing;
  /// Per-deck access key from the last pairing (see the class doc).
  String? _deckKey;
  String? _error;
  String _status = 'idle';
  WebSocket? _ws;
  int? _lastVersion;
  bool _disposed = false;
  bool _showServerUrl = false;

  /// Owned by this state and disposed with it — the URL field used to build
  /// a fresh controller per frame, leaking one per keystroke.
  late final TextEditingController _urlField;

  @override
  void initState() {
    super.initState();
    // A hint is only a placeholder — it does not populate TextField's value
    // or the state consumed by _pair(). Start with the live project backend;
    // _loadServerUrl() replaces it when the user has saved a custom URL.
    _serverUrl = _kDefaultServerUrl;
    _urlField = TextEditingController(text: _kDefaultServerUrl);
    _loadServerUrl();
  }

  @override
  void dispose() {
    _disposed = true;
    _ws?.close();
    _urlField.dispose();
    super.dispose();
  }

  Future<void> _loadServerUrl() async {
    try {
      final path = await _serverFile().timeout(_httpTimeout);
      final file = File(path);
      if (await file.exists()) {
        final url = (await file.readAsString()).trim();
        if (url.isEmpty) return;
        if (_disposed) return;
        setState(() {
          _serverUrl = url;
          _urlField.text = url;
        });
      }
    } catch (e) {
      // A settings file that cannot be read is not worth a red screen: the
      // user just retypes the URL. Logged, not shown.
      print('[pair-sheet] could not read the saved server URL: $e');
    }
  }

  Future<String> _serverFile() async {
    final dir = await getApplicationDocumentsDirectory();
    return '${dir.path}/dreamtx_server.txt';
  }

  Future<void> _saveServerUrl(String url) async {
    try {
      final path = await _serverFile().timeout(_httpTimeout);
      await File(path).writeAsString(url.trim());
    } catch (e) {
      print('[pair-sheet] could not save the server URL: $e');
      if (!_disposed) {
        setState(() => _error = 'Could not save the server URL: $e');
      }
    }
  }

  /// Safe setState after any await — a disposed sheet never updates itself.
  void _update(VoidCallback fn) {
    if (_disposed) return;
    setState(fn);
  }

  Future<void> _pair() async {
    final url = _serverUrl?.trim();
    if (url == null || url.isEmpty) {
      _update(() => _error = 'Enter a DreamTX server URL to continue.');
      return;
    }
    // Keep the editable field and network state in sync if the user pasted
    // leading/trailing whitespace around the origin.
    _urlField.text = url;
    unawaited(_saveServerUrl(url));
    _update(() {
      _error = null;
      _status = 'pairing…';
    });
    final http = HttpClient()..connectionTimeout = _httpTimeout;
    try {
      final req = await http.postUrl(Uri.parse('$url/pair')).timeout(_httpTimeout);
      req.headers.contentType = ContentType.json;
      req.write(jsonEncode({'deckId': widget.deck['id']}));
      final resp = await req.close().timeout(_httpTimeout);
      final bodyText =
          await resp.transform(utf8.decoder).join().timeout(_httpTimeout);
      final decoded = jsonDecode(bodyText); // malformed JSON → the catch below
      if (decoded is! Map<String, dynamic>) {
        _update(() {
          _error = 'pairing failed — the server sent an unexpected response';
          _status = 'idle';
        });
        return;
      }
      final body = decoded;
      if (body['ok'] == true) {
        final key = _pairingKeyFrom(body);
        _update(() {
          _pairing = body;
          _deckKey = key;
          _status = 'paired — waiting for your AI';
        });
        // The Durable Object holds the REAL deck state from the first
        // moment of pairing — the AI's first command has a deck to mutate
        // instead of an empty object, and every editor tab catches up from
        // the same source of truth. Bounded, logged, never fatal: a failed
        // init surfaces in the status line, pairing still completes.
        await _pushInitialState(url);
        _connect(url);
      } else {
        _update(() {
          _error = body['error']?.toString() ?? 'pairing failed';
          _status = 'idle';
        });
      }
    } catch (e) {
      // Keep platform-specific networking details (including the hostname)
      // out of the UI. The diagnostic stays in the device log.
      print('[pair-sheet] pairing request failed: $e');
      _update(() {
        _error = _pairErrorMessage(e);
        _status = 'idle';
      });
    } finally {
      // The client is always released, success or failure.
      http.close();
    }
  }

  String _pairErrorMessage(Object error) {
    if (error is SocketException) {
      final details =
          '${error.message} ${error.osError?.message ?? ''}'.toLowerCase();
      if (details.contains('failed host lookup') ||
          details.contains('no address associated') ||
          details.contains('name or service not known')) {
        return 'Couldn’t find the DreamTX server on this network. Check your '
            'connection, VPN or Private DNS, then try again.';
      }
      return 'Could not connect to the DreamTX server. Check your connection '
          'and try again.';
    }
    if (error is TimeoutException) {
      return 'The DreamTX server took too long to respond. Please try again.';
    }
    if (error is HandshakeException) {
      return 'A secure connection to the DreamTX server could not be made. '
          'Check your device date and network, then try again.';
    }
    return 'Could not pair with the DreamTX server. Check your connection '
        'and try again.';
  }

  /// The per-deck access key the server mints with a pairing. Accepts the
  /// documented field and the older alias, so an older server keeps working.
  static String? _pairingKeyFrom(Map<String, dynamic> body) {
    for (final field in const ['pairingKey', 'deckKey']) {
      final value = body[field];
      if (value is String && value.isNotEmpty) return value;
    }
    return null;
  }

  /// POST /pair/revoke — the kill switch for a leaked MCP URL. Best-effort
  /// and bounded: a failed revoke is reported, never silently swallowed.
  Future<void> _revoke() async {
    final url = _serverUrl;
    final deckId = widget.deck['id']?.toString();
    if (url == null || url.isEmpty || deckId == null) {
      _update(() => _error = 'Pair first, then revoke.');
      return;
    }
    _update(() {
      _error = null;
      _status = 'revoking…';
    });
    final http = HttpClient()..connectionTimeout = _httpTimeout;
    try {
      final req = await http.postUrl(Uri.parse('$url/pair/revoke')).timeout(_httpTimeout);
      req.headers.contentType = ContentType.json;
      req.write(jsonEncode({'deckId': deckId}));
      final resp = await req.close().timeout(_httpTimeout);
      final bodyText = await resp.transform(utf8.decoder).join().timeout(_httpTimeout);
      final response = jsonDecode(bodyText);
      final ok = resp.statusCode < 400 && response is Map && response['ok'] == true;
      _ws?.close();
      _update(() {
        _pairing = null;
        _deckKey = null;
        _status = ok ? 'revoked — the MCP URL no longer works' : 'revoke failed (${resp.statusCode})';
      });
    } catch (e) {
      _update(() {
        _status = 'revoke failed';
        _error = 'server unreachable: $e';
      });
    } finally {
      http.close();
    }
  }

  /// POST /decks/<id>/init with the current deck — the Durable Object's
  /// baseline. Bounded and always released; a failure is visible (status)
  /// but never blocks the WebSocket leg that follows.
  Future<void> _pushInitialState(String serverUrl) async {
    final http = HttpClient()..connectionTimeout = _httpTimeout;
    try {
      final deckId = widget.deck['id'].toString();
      final req = await http
          .postUrl(Uri.parse('$serverUrl/decks/$deckId/init'))
          .timeout(_httpTimeout);
      req.headers.contentType = ContentType.json;
      final key = _deckKey;
      if (key != null) req.headers.set('x-dreamtx-deck-key', key);
      req.write(jsonEncode({'deck': widget.deck, if (key != null) 'key': key}));
      final resp = await req.close().timeout(_httpTimeout);
      await resp.transform(utf8.decoder).join().timeout(_httpTimeout);
      if (resp.statusCode >= 400) {
        _update(() => _status = 'paired — deck sync failed (${resp.statusCode})');
      }
    } catch (e) {
      print('[pair-sheet] deck init push failed: $e');
      _update(() => _status = 'paired — deck sync failed');
    } finally {
      http.close();
    }
  }

  void _connect(String serverUrl) {
    final deckId = widget.deck['id'].toString();
    final wsUri = Uri.parse(serverUrl).replace(
      scheme: Uri.parse(serverUrl).scheme == 'https' ? 'wss' : 'ws',
      path: '/decks/$deckId/ws',
      queryParameters: _deckKey == null ? null : <String, dynamic>{'key': _deckKey!},
    );
    WebSocket.connect(wsUri.toString()).timeout(_wsTimeout).then((ws) {
      if (_disposed) {
        // The sheet died mid-connect: own the socket just long enough to
        // close it — never leak it.
        ws.close();
        return;
      }
      _ws = ws;
      ws.add(jsonEncode({'type': 'subscribe', 'since_version': _lastVersion}));
      ws.listen(
        (msg) {
          try {
            final data = jsonDecode(msg.toString()) as Map<String, dynamic>;
            final version = data['version'];
            if (version is num) _lastVersion = version.toInt();
            final deck = data['deck'];
            if ((data['type'] == 'update' ||
                    data['type'] == 'snapshot' ||
                    data['type'] == 'reset') &&
                deck is Map<String, dynamic>) {
              // The AI's edit arrives as the whole deck: hand it to the
              // editor so the canvas reflects it live (the editor applies,
              // persists and records undo), then report the version.
              widget.onDeckUpdate?.call(deck);
              _update(() => _status = 'live — version ${data['version']}');
            } else if (data['type'] == 'hello') {
              _update(() => _status = 'connected');
            } else if (data['type'] == 'update' ||
                data['type'] == 'snapshot' ||
                data['type'] == 'reset') {
              _update(() => _status = 'live — version ${data['version']}');
            }
          } catch (e) {
            print('[pair-sheet] unparseable ws message: $e');
          }
        },
        onDone: () => _update(() => _status = 'disconnected — tap reconnect'),
        onError: (e) {
          print('[pair-sheet] websocket error: $e');
          _update(() => _status = 'disconnected — tap reconnect');
        },
      );
    }).catchError((e) {
      print('[pair-sheet] websocket connect failed: $e');
      _update(() => _status = 'websocket failed: $e');
    });
  }

  @override
  Widget build(BuildContext context) {
    final pairing = _pairing;
    final mcpUrl = pairing == null
        ? null
        : '$_serverUrl/p/${pairing['token']}/mcp';
    // The sheet is capped at ~88% of the screen and its surplus SCROLLS:
    // with the URL field focused, a multi-line error and the status row on
    // the table, the min-size column could exceed the modal's height on
    // small screens (RenderFlex overflow). The keyboard inset itself is
    // applied by the shared dreamSheet wrapper at the call site; this
    // sheet only adds its own breathing room.
    final maxH = MediaQuery.of(context).size.height * 0.88;
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 20, 20, 20),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: maxH),
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text('Pair with your AI',
                  style: Theme.of(context).textTheme.titleLarge),
              const SizedBox(height: 8),
              const Text(
                'Add the URL as a custom connector in the AI client\'s '
                'settings (Claude: Settings > Connectors — not in the '
                'chat). It controls this deck only — for 24 hours.',
              ),
              const SizedBox(height: 16),
              Row(
                children: [
                  Expanded(
                    child: Text(
                      _serverUrl == _kDefaultServerUrl
                          ? 'Server: DreamTX Cloud'
                          : 'Server: Custom',
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                  ),
                  TextButton.icon(
                    onPressed: () =>
                        setState(() => _showServerUrl = !_showServerUrl),
                    icon: Icon(
                      _showServerUrl ? Icons.expand_less : Icons.edit_outlined,
                      size: 18,
                    ),
                    label: Text(_showServerUrl ? 'Hide URL' : 'Change'),
                  ),
                ],
              ),
              if (_showServerUrl) ...[
                TextField(
                  style: const TextStyle(color: kText, fontSize: 14),
                  cursorColor: kPurple,
                  decoration: darkInput(
                    label: 'Custom DreamTX server URL',
                    hint: _kDefaultServerUrl,
                  ),
                  controller: _urlField,
                  onChanged: (v) => setState(() => _serverUrl = v.trim()),
                  onSubmitted: _saveServerUrl,
                ),
                const SizedBox(height: 12),
              ],
              const SizedBox(height: 4),
              if (mcpUrl != null) ...[
                _CopyRow(
                    label: 'Pairing code', value: pairing!['code'].toString()),
                _CopyRow(label: 'MCP URL', value: mcpUrl),
                const SizedBox(height: 8),
              ],
              if (_error != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Text(
                    // Bounded: a raw exception can be a screenful; three
                    // lines carry the reason, the log keeps the rest.
                    _error!,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: Theme.of(context).colorScheme.error),
                  ),
                ),
              Row(
                children: [
                  Expanded(
                    child: FilledButton.icon(
                      icon: const Icon(Icons.link),
                      label: const Text('Generate pairing code'),
                      onPressed: _pair,
                    ),
                  ),
                  if (mcpUrl != null) ...[
                    const SizedBox(width: 8),
                    OutlinedButton.icon(
                      icon: const Icon(Icons.link_off),
                      label: const Text('Revoke'),
                      onPressed: _revoke,
                    ),
                  ],
                ],
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  Icon(
                    _status.contains('live') || _status.contains('connected')
                        ? Icons.circle
                        : Icons.circle_outlined,
                    size: 12,
                    color: _status.contains('live') ||
                            _status.contains('connected')
                        ? Colors.green
                        : Colors.grey,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      'Deck status: $_status',
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _CopyRow extends StatelessWidget {
  const _CopyRow({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(label, style: Theme.of(context).textTheme.labelSmall),
                Text(
                  value,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
              ],
            ),
          ),
          IconButton(
            icon: const Icon(Icons.copy),
            tooltip: 'Copy',
            onPressed: () => Clipboard.setData(ClipboardData(text: value)),
          ),
        ],
      ),
    );
  }
}

import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'logic.dart' as logic;
import 'logic.dart' show ScanResult, ShingoState;
import 'server_api.dart';

/// デモ用の操作（日付を進める・全コンプリートなど）を出すかどうか。
/// 開発中は表示し、リリースビルドでは隠す。審査用に出したいときは
/// `--dart-define=SHINGO_DEMO=true` を付けてビルドする。
const bool kDemo = bool.fromEnvironment('SHINGO_DEMO', defaultValue: !kReleaseMode);

/// 収集記録を持ち、変わるたびに端末へ保存する。
///
/// 収集はすべて端末の中で完結する。サーバーと通信するのは、
/// クーポンを消費済みにするときの照合と、読み取り記録の送信（電波があるときだけ）。
class AppStore extends ChangeNotifier {
  AppStore(SharedPreferences prefs, {ServerApi? api})
      : _prefs = prefs,
        _api = api ?? ServerApi(),
        _state = _load(prefs),
        _pending = _loadPending(prefs);

  static const _key = 'shingo-meguri-v1';
  static const _pendingKey = 'shingo-meguri-pending-v1';

  /// 送信待ちを貯めすぎないための上限（古いものから捨てる）
  static const _pendingLimit = 500;

  final SharedPreferences _prefs;
  final ServerApi _api;
  ShingoState _state;
  List<PendingScan> _pending;
  bool _flushing = false;

  ShingoState get state => _state;

  /// サーバーへの送信待ちの読み取り記録
  List<PendingScan> get pendingScans => List.unmodifiable(_pending);

  String today() => logic.currentDateKey(_state);

  static ShingoState _load(SharedPreferences prefs) {
    try {
      final raw = prefs.getString(_key);
      if (raw == null) return const ShingoState();
      return ShingoState.fromJson(jsonDecode(raw));
    } catch (_) {
      return const ShingoState();
    }
  }

  static List<PendingScan> _loadPending(SharedPreferences prefs) {
    try {
      final raw = jsonDecode(prefs.getString(_pendingKey) ?? '[]');
      if (raw is! List) return [];
      return raw.map(PendingScan.fromJson).whereType<PendingScan>().toList();
    } catch (_) {
      return [];
    }
  }

  void _commit(ShingoState next) {
    _state = next;
    _prefs.setString(_key, jsonEncode(next.toJson()));
    notifyListeners();
  }

  void _savePending() {
    if (_pending.length > _pendingLimit) {
      _pending = _pending.sublist(_pending.length - _pendingLimit);
    }
    _prefs.setString(_pendingKey, jsonEncode([for (final s in _pending) s.toJson()]));
  }

  ScanResult scanSpot(String spotId) {
    final result = logic.scan(_state, spotId, today());
    if (result.ok) {
      _commit(result.state);
      _pending = [..._pending, PendingScan(spotId, today(), DateTime.now().hour)];
      _savePending();
      flushScans();
    }
    return result;
  }

  /// 送信待ちの読み取り記録を送る。電波がなければ何もせず、次の機会に送る。
  Future<void> flushScans() async {
    if (!_api.enabled || _flushing || _pending.isEmpty) return;
    _flushing = true;
    try {
      while (_pending.isNotEmpty) {
        final batch = _pending.take(ServerApi.batchSize).toList();
        if (!await _api.sendScans(batch)) break;
        _pending = _pending.sublist(batch.length);
        _savePending();
      }
    } finally {
      _flushing = false;
    }
  }

  /// 担当者がクーポンを消費済みにする。サーバーで「この端末で1回目か」を照合する。
  Future<RedeemOutcome> redeemBenefit(String id) async {
    if (!_api.enabled) {
      // サーバー未設定（開発中・デモ）は端末の中だけで消費済みにする
      final ok = _consume(id, today());
      return RedeemOutcome(ok ? RedeemStatus.accepted : RedeemStatus.failed, redeemedOn: today());
    }
    final outcome = await _api.redeem(id);
    switch (outcome.status) {
      case RedeemStatus.accepted:
        _consume(id, today());
      case RedeemStatus.alreadyRedeemed:
        // 入れ直す前に使っていた。サーバーの記録に合わせて消費済みにする
        _consume(id, outcome.redeemedOn ?? today());
      case RedeemStatus.offline:
      case RedeemStatus.failed:
        break;
    }
    return outcome;
  }

  bool _consume(String id, String date) {
    final result = logic.consume(_state, id, date);
    if (result.ok) _commit(result.state);
    return result.ok;
  }

  void advanceDay() => _commit(logic.advanceDay(_state));
  void armSato() => _commit(logic.armSato(_state));
  void clearForce() => _commit(_state.copyWith(clearForce: true));
  void grantAll() => _commit(logic.grantAll(_state, today()));
  void reset() => _commit(const ShingoState());
}

/// 画面のどこからでも記録を読めるようにする。記録が変わると、読んでいる画面が描き直される。
class StoreScope extends InheritedNotifier<AppStore> {
  const StoreScope({super.key, required AppStore store, required super.child})
      : super(notifier: store);

  static AppStore of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<StoreScope>()!.notifier!;

  /// 描き直しが要らない場面（ボタンを押したときなど）で使う
  static AppStore read(BuildContext context) =>
      context.getInheritedWidgetOfExactType<StoreScope>()!.notifier!;
}

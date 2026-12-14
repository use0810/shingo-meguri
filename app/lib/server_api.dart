// サーバー（server/template.yaml）とのやりとり。
//
// - POST /redeem  クーポンを消費済みにするときの照合（端末ごとに1回）
// - POST /events  QR の読み取り記録（利用状況の集計用）
//
// どちらも電波があるときだけ通信する。アプリの他の機能は通信なしで動く。

import 'dart:convert';
import 'dart:io' show Platform;

import 'package:android_id/android_id.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import 'package:uuid/uuid.dart';

import 'logic.dart' show dateKey;

/// サーバーの URL。ビルド時に `--dart-define=SHINGO_API=https://…` で渡す。
/// 空のときは通信せず、端末の中だけで動く（開発中・デモ用）。
const String kApiBase = String.fromEnvironment('SHINGO_API');

enum RedeemStatus {
  /// 照合OK。この端末で初めての利用
  accepted,

  /// この端末ではすでに使われている
  alreadyRedeemed,

  /// 電波がない・サーバーに届かない
  offline,

  /// それ以外の失敗
  failed,
}

class RedeemOutcome {
  const RedeemOutcome(this.status, {this.redeemedOn});
  final RedeemStatus status;

  /// サーバーに記録された利用日（端末の現地日付 yyyy-mm-dd）
  final String? redeemedOn;
}

/// 送信待ちの読み取り記録
class PendingScan {
  const PendingScan(this.spotId, this.date, this.hour);
  final String spotId;

  /// 読み取った日（端末の現地日付 yyyy-mm-dd）
  final String date;

  /// 読み取った時刻の「時」（0〜23）。時間帯ごとの集計に使う
  final int hour;

  Map<String, Object> toJson() => {'spotId': spotId, 'date': date, 'hour': hour};

  static PendingScan? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final spotId = raw['spotId'];
    final date = raw['date'];
    final hour = raw['hour'];
    if (spotId is! String || date is! String) return null;
    return PendingScan(spotId, date, hour is int && hour >= 0 && hour < 24 ? hour : 12);
  }
}

/// サーバーに返された ISO8601 の日時を、端末の現地日付に直す
String? localDateKey(Object? iso) {
  if (iso is! String) return null;
  final parsed = DateTime.tryParse(iso);
  return parsed == null ? null : dateKey(parsed.toLocal());
}

class ServerApi {
  ServerApi({http.Client? client, Future<String> Function()? deviceId, String base = kApiBase})
      : _client = client ?? http.Client(),
        _deviceId = deviceId ?? DeviceId.get,
        _base = base;

  final http.Client _client;
  final Future<String> Function() _deviceId;
  final String _base;

  /// 1回に送る読み取り記録の上限（サーバー側も50件まで）
  static const int batchSize = 50;

  bool get enabled => _base.isNotEmpty;

  Future<http.Response> _post(String path, Map<String, Object?> body) async {
    return _client
        .post(
          Uri.parse('$_base$path'),
          headers: const {'content-type': 'application/json'},
          body: jsonEncode({'deviceId': await _deviceId(), 'platform': DeviceId.platform, ...body}),
        )
        .timeout(const Duration(seconds: 10));
  }

  Future<RedeemOutcome> redeem(String benefitId) async {
    try {
      final response = await _post('/redeem', {'benefitId': benefitId});
      final body = _json(response.body);
      return switch (response.statusCode) {
        200 => RedeemOutcome(RedeemStatus.accepted, redeemedOn: localDateKey(body['redeemedAt'])),
        409 => RedeemOutcome(RedeemStatus.alreadyRedeemed, redeemedOn: localDateKey(body['redeemedAt'])),
        _ => const RedeemOutcome(RedeemStatus.failed),
      };
    } on Exception {
      // SocketException・TimeoutException・ClientException など、届かなかったもの
      return const RedeemOutcome(RedeemStatus.offline);
    }
  }

  /// 読み取り記録を送る。受け取ってもらえたら true（送信待ちから消してよい）。
  Future<bool> sendScans(List<PendingScan> scans) async {
    if (scans.isEmpty) return true;
    try {
      final response = await _post('/events', {
        'scans': [for (final s in scans.take(batchSize)) s.toJson()],
      });
      // 400 は送り直しても通らないので、受け取ったものとして捨てる
      return response.statusCode == 200 || response.statusCode == 400;
    } on Exception {
      return false;
    }
  }

  static Map<String, Object?> _json(String text) {
    try {
      final value = jsonDecode(text);
      return value is Map<String, Object?> ? value : const {};
    } on FormatException {
      return const {};
    }
  }
}

/// アプリを入れ直しても変わらない端末ID（のハッシュ）。
///
/// - iPhone：初回に作った乱数をキーチェーンに保存する（アプリを消しても残る）
/// - Android：ANDROID_ID を使う（アプリを入れ直しても同じ値。端末を初期化すると変わる）
///
/// どちらもアプリ固有の値と混ぜて SHA-256 にしてから送るので、元の値はサーバーに残らない。
abstract final class DeviceId {
  static const _salt = 'shingo-meguri:v1:';
  static const _key = 'shingo-meguri-device';
  static String? _cached;

  static String get platform {
    if (kIsWeb) return 'unknown';
    if (Platform.isIOS) return 'ios';
    if (Platform.isAndroid) return 'android';
    return 'unknown';
  }

  static Future<String> get() async {
    if (_cached != null) return _cached!;
    String? raw;
    if (!kIsWeb && Platform.isAndroid) {
      raw = await const AndroidId().getId();
    }
    if (raw == null || raw.isEmpty) {
      const storage = FlutterSecureStorage();
      raw = await storage.read(key: _key);
      if (raw == null) {
        raw = const Uuid().v4();
        await storage.write(key: _key, value: raw);
      }
    }
    return _cached = hash(raw);
  }

  @visibleForTesting
  static String hash(String raw) => sha256.convert(utf8.encode('$_salt$raw')).toString();
}

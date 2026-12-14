// サーバーとのやりとりを、偽の HTTP クライアントで確かめる（実際には通信しない）。
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shingo_meguri/server_api.dart';
import 'package:shingo_meguri/store.dart';

const device = 'dev';

ServerApi apiWith(Future<http.Response> Function(http.Request) handler) =>
    ServerApi(client: MockClient(handler), deviceId: () async => device, base: 'https://api.test');

Future<AppStore> storeWith(ServerApi api) async {
  SharedPreferences.setMockInitialValues({});
  return AppStore(await SharedPreferences.getInstance(), api: api);
}

http.Response json(int status, Map<String, Object?> body) =>
    http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json'});

void main() {
  group('redeem', () {
    test('sends the device and coupon and reports acceptance', () async {
      late Map<String, dynamic> sent;
      final api = apiWith((req) async {
        expect(req.url.toString(), 'https://api.test/redeem');
        sent = jsonDecode(req.body) as Map<String, dynamic>;
        return json(200, {'ok': true, 'redeemedAt': '2026-11-20T03:00:00.000Z'});
      });
      final outcome = await api.redeem('sato');
      expect(outcome.status, RedeemStatus.accepted);
      expect(sent['deviceId'], device);
      expect(sent['benefitId'], 'sato');
    });

    test('409 means this phone already used it', () async {
      final api = apiWith((_) async => json(409, {'ok': false, 'redeemedAt': '2026-11-01T03:00:00.000Z'}));
      final outcome = await api.redeem('complete');
      expect(outcome.status, RedeemStatus.alreadyRedeemed);
      expect(outcome.redeemedOn, '2026-11-01');
    });

    test('no signal is reported as offline, server errors as failed', () async {
      expect((await apiWith((_) async => throw const SocketException('no')).redeem('sato')).status,
          RedeemStatus.offline);
      expect((await apiWith((_) async => http.Response('oops', 500)).redeem('sato')).status, RedeemStatus.failed);
    });
  });

  group('store', () {
    test('a coupon is consumed only after the server accepts it', () async {
      var answer = 503;
      final store = await storeWith(apiWith((_) async => json(answer, {'ok': answer == 200})));
      store.grantAll();

      expect((await store.redeemBenefit('sato')).status, RedeemStatus.failed);
      expect(store.state.consumed, isEmpty);

      answer = 200;
      expect((await store.redeemBenefit('sato')).status, RedeemStatus.accepted);
      expect(store.state.consumed.containsKey('sato'), isTrue);
    });

    test('after a reinstall the server record marks the coupon used', () async {
      final store = await storeWith(apiWith((_) async => json(409, {'redeemedAt': '2026-11-01T03:00:00.000Z'})));
      store.grantAll();
      final outcome = await store.redeemBenefit('complete');
      expect(outcome.status, RedeemStatus.alreadyRedeemed);
      expect(store.state.consumed['complete'], '2026-11-01');
    });

    test('scans wait while offline and are sent once there is signal', () async {
      var online = false;
      final received = <Map<String, dynamic>>[];
      final store = await storeWith(apiWith((req) async {
        if (!online) throw const SocketException('no signal');
        final body = jsonDecode(req.body) as Map<String, dynamic>;
        received.addAll((body['scans'] as List).cast<Map<String, dynamic>>());
        return json(200, {'ok': true});
      }));

      store.scanSpot('christ');
      store.scanSpot('onsen');
      // 読み取りのたびに裏で送信を試みるので、それが終わるのを待つ
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(store.pendingScans.length, 2);
      expect(received, isEmpty);

      online = true;
      await store.flushScans();
      expect(store.pendingScans, isEmpty);
      expect(received.map((s) => s['spotId']), ['christ', 'onsen']);
      expect(received.first['hour'], inInclusiveRange(0, 23));
    });

    test('without a server URL everything stays on the phone', () async {
      SharedPreferences.setMockInitialValues({});
      final store = AppStore(await SharedPreferences.getInstance(), api: ServerApi(base: ''));
      store.grantAll();
      expect((await store.redeemBenefit('sato')).status, RedeemStatus.accepted);
      expect(store.state.consumed.containsKey('sato'), isTrue);
    });
  });

  test('the device id is hashed before it leaves the phone', () {
    final hashed = DeviceId.hash('raw-android-id');
    expect(hashed, matches(RegExp(r'^[a-f0-9]{64}$')));
    expect(hashed, isNot(contains('raw-android-id')));
    expect(DeviceId.hash('raw-android-id'), hashed);
  });
}

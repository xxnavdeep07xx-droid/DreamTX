import 'package:flutter_test/flutter_test.dart';

import 'package:dreamtx/core/deck_import.dart';

void main() {
  group('deck import IDs', () {
    test('accepts portable IDs used by the app and Rust engine', () {
      expect(isSafeDeckId('d1'), isTrue);
      expect(isSafeDeckId('d7f4a7c15'), isTrue);
      expect(isSafeDeckId('deck_02-A'), isTrue);
    });

    test('rejects path components and IDs outside the portable format', () {
      for (final id in <Object?>[
        null,
        '',
        '../decks/victim',
        'one/two',
        r'one\two',
        'deck id',
        'x' * 129,
      ]) {
        expect(isSafeDeckId(id), isFalse, reason: '$id must be re-keyed');
      }
    });

    test('re-keys unsafe and duplicate IDs while preserving unique safe IDs', () {
      final safeDeck = <String, dynamic>{'id': 'd1', 'title': 'Keep'};
      expect(prepareImportedDeck(safeDeck, {'d2'})['id'], 'd1');

      for (final id in <String>['../decks/victim', 'd2']) {
        final imported = prepareImportedDeck(
          <String, dynamic>{'id': id, 'title': 'Imported'},
          {'d2'},
        );
        expect(isSafeDeckId(imported['id']), isTrue);
        expect(imported['id'], isNot(id));
        expect(imported['id'], isNot('d2'));
        expect(imported['title'], 'Imported');
      }
    });
  });

  group('deck import shape', () {
    test('requires a slides list and DNA map', () {
      expect(deckImportProblem(null), isNotNull);
      expect(deckImportProblem(<String, dynamic>{'slides': <Object>[]}), isNotNull);
      expect(
        deckImportProblem(<String, dynamic>{'slides': <Object>[], 'dna': 'swiss'}),
        isNotNull,
        reason: 'a non-map DNA value must not pass the import check',
      );
      expect(
        deckImportProblem(<String, dynamic>{'slides': <Object>[], 'dna': <String, Object>{}}),
        isNull,
      );
    });
  });
}

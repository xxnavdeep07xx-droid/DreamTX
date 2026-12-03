import 'dart:math' as math;

/// Deck identifiers accepted as portable app/worker IDs. Store paths are
/// separately encoded, so even a legacy or AI-supplied ID cannot escape the
/// app's deck directory. Imports with non-portable IDs are assigned a fresh
/// one before they are saved or shared with the Worker.
bool isSafeDeckId(Object? value) {
  if (value is! String || value.isEmpty || value.length > 128) return false;
  return value.codeUnits.every((unit) =>
      (unit >= 0x30 && unit <= 0x39) ||
      (unit >= 0x41 && unit <= 0x5a) ||
      (unit >= 0x61 && unit <= 0x7a) ||
      unit == 0x5f ||
      unit == 0x2d);
}

/// Basic shape check before asking deck-core to deserialize an imported deck.
/// The Rust command remains the authoritative schema validator; this catches
/// the common file-selection mistakes early with a useful UI message.
String? deckImportProblem(Object? value) {
  if (value is! Map<String, dynamic>) {
    return 'That file is not a DreamTX deck (.json).';
  }
  if (value['slides'] is! List) {
    return 'That deck is missing its slides list.';
  }
  if (value['dna'] is! Map) {
    return 'That deck has an invalid design family.';
  }
  return null;
}

/// Copy an imported deck and replace its ID when it is unsafe for URLs or
/// already exists in this library. Existing valid IDs are preserved so their
/// local resource scope remains stable.
Map<String, dynamic> prepareImportedDeck(
  Map<String, dynamic> deck,
  Set<String> existingIds,
) {
  final imported = Map<String, dynamic>.from(deck);
  final id = imported['id'];
  if (!isSafeDeckId(id) || existingIds.contains(id)) {
    imported['id'] = newSafeDeckId(existingIds);
  }
  return imported;
}

/// Generate a 128-bit random ID using the platform CSPRNG. This is for IDs
/// created by import/remapping; the deck's design seed is a separate value.
String newSafeDeckId(Set<String> existingIds) {
  final random = math.Random.secure();
  for (var attempt = 0; attempt < 16; attempt++) {
    final hex = List<int>.generate(16, (_) => random.nextInt(256))
        .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
        .join();
    final id = 'd$hex';
    if (!existingIds.contains(id)) return id;
  }
  throw StateError('could not generate a unique deck ID');
}

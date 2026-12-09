// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint16, euint64, externalEuint8, externalEbool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Blindvein — a 4-minute sealed-claim gold rush on an encrypted goldfield
/// @notice Each match has its own hidden 6x6 goldfield generated with encrypted randomness.
/// While the clock runs, every player acts freely and as often as they like:
///   - SAMPLE a cell: only you learn its grade.
///   - CLAIM a cell: costs 6 gold; pays the cell's grade only if nobody else claimed it.
/// Where you act and whether you sampled or claimed are both encrypted. Opponents only see
/// that you made a move. Claims are tracked as encrypted 64-bit masks, so collisions are
/// detected as claims arrive, under encryption. When time is up, each player's score is
/// computed under encryption and the whole field is made publicly decryptable.
contract BlindveinMatch is ZamaEthereumConfig {
    uint8 public constant SIZE = 6;
    uint8 public constant CELLS = 36;
    uint8 public constant MAX_PLAYERS = 4;
    uint8 public constant CLAIM_FEE = 6;
    uint8 public constant CLAIM_MARK = 255; // what a player decrypts for a move that was a claim
    uint64 public constant DURATION = 4 minutes;

    enum Phase {
        Lobby,
        Live,
        Done
    }

    struct Match {
        address host;
        Phase phase;
        uint8 playerCount;
        uint8 scoredMask; // seats whose score has been computed
        uint64 endsAt;
        address[4] players;
        uint16[4] moveCount;
        euint8[36] cells;
        euint64 claimedOnce; // cells claimed at least once
        euint64 claimedTwice; // cells claimed more than once: busted
    }

    struct Seat {
        euint64 claims; // this player's claimed cells
        euint8 claimCount;
        euint16 score;
        euint8[] results; // per move, readable only by this player: grade, or CLAIM_MARK
    }

    mapping(uint256 => Match) private _matches;
    mapping(uint256 => mapping(uint8 => Seat)) private _seats;
    mapping(uint256 => mapping(address => uint8)) private _seatOf; // 1-based
    uint256 public matchCount;

    event MatchCreated(uint256 indexed matchId, address indexed host);
    event PlayerJoined(uint256 indexed matchId, address indexed player, uint8 seat);
    event MatchStarted(uint256 indexed matchId, uint64 endsAt);
    event Moved(uint256 indexed matchId, address indexed player, uint16 moveIndex);
    event Scored(uint256 indexed matchId, uint8 seat);
    event Revealed(uint256 indexed matchId);

    error NoMatch();
    error WrongPhase();
    error Full();
    error AlreadyJoined();
    error NotHost();
    error NotEnoughPlayers();
    error NotPlayer();
    error TimeUp();
    error StillRunning();
    error AlreadyScored();
    error BadSeat();

    // ───────────────────────────── lobby ─────────────────────────────

    function createMatch() external returns (uint256 matchId) {
        matchId = ++matchCount;
        Match storage m = _matches[matchId];
        m.host = msg.sender;
        _generate(m);
        m.claimedOnce = FHE.asEuint64(0);
        m.claimedTwice = FHE.asEuint64(0);
        FHE.allowThis(m.claimedOnce);
        FHE.allowThis(m.claimedTwice);
        emit MatchCreated(matchId, msg.sender);
        _join(matchId, m);
    }

    function joinMatch(uint256 matchId) external {
        Match storage m = _get(matchId);
        if (m.phase != Phase.Lobby) revert WrongPhase();
        _join(matchId, m);
    }

    function _join(uint256 matchId, Match storage m) private {
        if (_seatOf[matchId][msg.sender] != 0) revert AlreadyJoined();
        if (m.playerCount >= MAX_PLAYERS) revert Full();
        uint8 seat = m.playerCount;
        m.players[seat] = msg.sender;
        m.playerCount = seat + 1;
        _seatOf[matchId][msg.sender] = seat + 1;
        Seat storage s = _seats[matchId][seat];
        s.claims = FHE.asEuint64(0);
        s.claimCount = FHE.asEuint8(0);
        FHE.allowThis(s.claims);
        FHE.allowThis(s.claimCount);
        emit PlayerJoined(matchId, msg.sender, seat);
    }

    function startMatch(uint256 matchId) external {
        Match storage m = _get(matchId);
        if (m.phase != Phase.Lobby) revert WrongPhase();
        if (msg.sender != m.host) revert NotHost();
        if (m.playerCount < 2) revert NotEnoughPlayers();
        m.phase = Phase.Live;
        m.endsAt = uint64(block.timestamp) + DURATION;
        emit MatchStarted(matchId, m.endsAt);
    }

    function _generate(Match storage m) private {
        // One hidden ore richness per 2x2 block (0..7), plus per-cell variation (0..3): grade 0..17.
        euint8[9] memory blocks;
        for (uint8 b = 0; b < 9; b++) blocks[b] = FHE.mul(FHE.randEuint8(8), uint8(2));
        for (uint8 i = 0; i < CELLS; i++) {
            uint8 b = ((i / SIZE) / 2) * 3 + ((i % SIZE) / 2);
            euint8 cell = FHE.add(blocks[b], FHE.randEuint8(4));
            FHE.allowThis(cell);
            m.cells[i] = cell;
        }
    }

    // ───────────────────────────── play ─────────────────────────────

    /// @notice A sealed move. `encCell` and `encIsClaim` come from one encrypted input.
    function move(uint256 matchId, externalEuint8 encCell, externalEbool encIsClaim, bytes calldata proof) external {
        Match storage m = _get(matchId);
        if (m.phase != Phase.Live) revert WrongPhase();
        if (block.timestamp >= m.endsAt) revert TimeUp();
        uint8 seat = _seat(matchId);
        Seat storage s = _seats[matchId][seat];

        euint8 cell = FHE.fromExternal(encCell, proof);
        ebool isClaim = FHE.fromExternal(encIsClaim, proof);

        // What the player learns: the grade for a sample, CLAIM_MARK for a claim.
        euint8 result = FHE.select(isClaim, FHE.asEuint8(CLAIM_MARK), _pick(m, cell));
        FHE.allowThis(result);
        FHE.allow(result, msg.sender);
        s.results.push(result);

        // Claims: update this player's mask and the global once/twice masks, all encrypted.
        euint64 bit = FHE.select(isClaim, FHE.shl(FHE.asEuint64(1), cell), FHE.asEuint64(0));
        m.claimedTwice = FHE.or(m.claimedTwice, FHE.and(m.claimedOnce, bit));
        m.claimedOnce = FHE.or(m.claimedOnce, bit);
        s.claims = FHE.or(s.claims, bit);
        s.claimCount = FHE.add(s.claimCount, FHE.select(isClaim, FHE.asEuint8(1), FHE.asEuint8(0)));
        FHE.allowThis(m.claimedTwice);
        FHE.allowThis(m.claimedOnce);
        FHE.allowThis(s.claims);
        FHE.allowThis(s.claimCount);

        uint16 idx = m.moveCount[seat];
        m.moveCount[seat] = idx + 1;
        emit Moved(matchId, msg.sender, idx);
    }

    // ───────────────────────────── scoring ─────────────────────────────

    /// @notice After the clock runs out, anyone can score a seat. Score =
    /// (sum of grades of cells only this player claimed) - 6 x claims, floored at 0.
    /// Scoring the last seat reveals everything.
    function scoreSeat(uint256 matchId, uint8 seat) external {
        Match storage m = _get(matchId);
        if (m.phase != Phase.Live) revert WrongPhase();
        if (block.timestamp < m.endsAt) revert StillRunning();
        if (seat >= m.playerCount) revert BadSeat();
        uint8 bitSeat = uint8(1) << seat;
        if (m.scoredMask & bitSeat != 0) revert AlreadyScored();

        Seat storage s = _seats[matchId][seat];
        euint64 unique = FHE.and(s.claims, FHE.not(m.claimedTwice));
        euint16 gain = FHE.asEuint16(0);
        for (uint8 i = 0; i < CELLS; i++) {
            ebool owned = FHE.ne(FHE.and(unique, uint64(1) << i), uint64(0));
            gain = FHE.add(gain, FHE.asEuint16(FHE.select(owned, m.cells[i], FHE.asEuint8(0))));
        }
        euint16 fee = FHE.mul(FHE.asEuint16(s.claimCount), uint16(CLAIM_FEE));
        euint16 score = FHE.select(FHE.ge(gain, fee), FHE.sub(gain, fee), FHE.asEuint16(0));
        FHE.allowThis(score);
        FHE.makePubliclyDecryptable(score);
        s.score = score;
        m.scoredMask |= bitSeat;
        emit Scored(matchId, seat);

        if (m.scoredMask == uint8((uint16(1) << m.playerCount) - 1)) _reveal(matchId, m);
    }

    function _reveal(uint256 matchId, Match storage m) private {
        m.phase = Phase.Done;
        for (uint8 i = 0; i < CELLS; i++) FHE.makePubliclyDecryptable(m.cells[i]);
        FHE.makePubliclyDecryptable(m.claimedTwice);
        for (uint8 p = 0; p < m.playerCount; p++) {
            FHE.makePubliclyDecryptable(_seats[matchId][p].claims);
            FHE.makePubliclyDecryptable(_seats[matchId][p].claimCount);
        }
        emit Revealed(matchId);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _get(uint256 matchId) private view returns (Match storage m) {
        m = _matches[matchId];
        if (m.host == address(0)) revert NoMatch();
    }

    function _seat(uint256 matchId) private view returns (uint8) {
        uint8 s = _seatOf[matchId][msg.sender];
        if (s == 0) revert NotPlayer();
        return s - 1;
    }

    /// @dev Picks cells[idx] without learning idx. Out-of-range idx yields 0.
    function _pick(Match storage m, euint8 idx) private returns (euint8 acc) {
        acc = FHE.asEuint8(0);
        for (uint8 i = 0; i < CELLS; i++) {
            acc = FHE.select(FHE.eq(idx, i), m.cells[i], acc);
        }
    }

    // ───────────────────────────── views ─────────────────────────────

    function getMatch(
        uint256 matchId
    )
        external
        view
        returns (
            address host,
            Phase phase,
            uint8 playerCount,
            uint8 scoredMask,
            uint64 endsAt,
            address[4] memory players,
            uint16[4] memory moveCount
        )
    {
        Match storage m = _matches[matchId];
        return (m.host, m.phase, m.playerCount, m.scoredMask, m.endsAt, m.players, m.moveCount);
    }

    function getCells(uint256 matchId) external view returns (euint8[36] memory) {
        return _matches[matchId].cells;
    }

    function getBusted(uint256 matchId) external view returns (euint64) {
        return _matches[matchId].claimedTwice;
    }

    function getResults(uint256 matchId, uint8 seat) external view returns (euint8[] memory) {
        return _seats[matchId][seat].results;
    }

    function getSeat(
        uint256 matchId,
        uint8 seat
    ) external view returns (euint64 claims, euint8 claimCount, euint16 score) {
        Seat storage s = _seats[matchId][seat];
        return (s.claims, s.claimCount, s.score);
    }

    function seatOf(uint256 matchId, address player) external view returns (uint8) {
        return _seatOf[matchId][player];
    }
}

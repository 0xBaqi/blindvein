// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, externalEuint8, externalEbool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Blindvein Rush — a 2–4 player sealed-move prospecting match on an encrypted goldfield
/// @notice Every match has its own hidden 6x6 goldfield generated with encrypted randomness.
/// Over 4 rounds, every player makes one sealed move per round: SAMPLE a cell (only you learn its
/// grade) or CLAIM a cell (max 2 claims). Both the cell and the kind of move are encrypted, so
/// opponents only see that you moved. When the match ends, any cell claimed more than once — by
/// anyone, including yourself — is busted and pays nothing. The contract finds collisions by
/// comparing encrypted claims with each other; nobody ever sees a move before the final reveal.
contract BlindveinRush is ZamaEthereumConfig {
    uint8 public constant SIZE = 6;
    uint8 public constant CELLS = 36;
    uint8 public constant MAX_PLAYERS = 4;
    uint8 public constant ROUNDS = 4;
    uint8 public constant MAX_CLAIMS = 2;
    uint8 public constant SAMPLE_MARK = 255; // what a player decrypts for a move that was a claim
    uint64 public constant ROUND_TIME = 10 minutes;

    enum Phase {
        Lobby,
        Playing,
        Scoring,
        Done
    }

    struct Match {
        address host;
        Phase phase;
        uint8 playerCount;
        uint8 round; // 0..ROUNDS-1 while playing
        uint8 movedThisRound; // bitmask of seats that moved this round
        uint64 roundDeadline;
        address[4] players;
        euint8[36] cells;
    }

    struct Move {
        bool made;
        euint8 result; // to the player: grade if sampled, SAMPLE_MARK if claimed
        euint8 target; // claimed cell, or a unique sentinel (>= 100) if not a claim
        euint8 claimGrade; // grade of the claimed cell, 0 if not a claim
    }

    mapping(uint256 => Match) private _matches;
    mapping(uint256 => mapping(uint8 => mapping(uint8 => Move))) private _moves; // match => seat => round
    mapping(uint256 => mapping(uint8 => euint8)) private _claimsUsed; // match => seat
    mapping(uint256 => mapping(uint8 => euint8)) private _scores; // match => seat
    mapping(uint256 => mapping(address => uint8)) private _seatOf; // 1-based
    uint256 public matchCount;

    event MatchCreated(uint256 indexed matchId, address indexed host);
    event PlayerJoined(uint256 indexed matchId, address indexed player, uint8 seat);
    event MatchStarted(uint256 indexed matchId, uint8 players);
    event Moved(uint256 indexed matchId, address indexed player, uint8 round);
    event RoundAdvanced(uint256 indexed matchId, uint8 round);
    event MatchFinished(uint256 indexed matchId);

    error NoMatch();
    error WrongPhase();
    error Full();
    error AlreadyJoined();
    error NotHost();
    error NotEnoughPlayers();
    error NotPlayer();
    error AlreadyMoved();
    error RoundStillOpen();

    // ───────────────────────────── lobby ─────────────────────────────

    /// @notice Create a match. Its goldfield is generated now, encrypted from birth.
    function createMatch() external returns (uint256 matchId) {
        matchId = ++matchCount;
        Match storage m = _matches[matchId];
        m.host = msg.sender;
        _generate(m);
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
        euint8 zero = FHE.asEuint8(0);
        FHE.allowThis(zero);
        _claimsUsed[matchId][seat] = zero;
        emit PlayerJoined(matchId, msg.sender, seat);
    }

    function startMatch(uint256 matchId) external {
        Match storage m = _get(matchId);
        if (m.phase != Phase.Lobby) revert WrongPhase();
        if (msg.sender != m.host) revert NotHost();
        if (m.playerCount < 2) revert NotEnoughPlayers();
        m.phase = Phase.Playing;
        m.roundDeadline = uint64(block.timestamp) + ROUND_TIME;
        emit MatchStarted(matchId, m.playerCount);
    }

    function _generate(Match storage m) private {
        // One hidden ore richness per 2x2 block (0..7), plus per-cell variation (0..3).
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

    /// @notice One sealed move per round. `encCell` and `encIsClaim` come from one encrypted input.
    /// A claim beyond your 2-claim limit silently becomes a sample.
    function move(uint256 matchId, externalEuint8 encCell, externalEbool encIsClaim, bytes calldata proof) external {
        Match storage m = _get(matchId);
        if (m.phase != Phase.Playing) revert WrongPhase();
        uint8 seat = _seat(matchId);
        uint8 bit = uint8(1) << seat;
        if (m.movedThisRound & bit != 0) revert AlreadyMoved();

        euint8 cell = FHE.fromExternal(encCell, proof);
        ebool wantsClaim = FHE.fromExternal(encIsClaim, proof);

        euint8 used = _claimsUsed[matchId][seat];
        ebool isClaim = FHE.and(wantsClaim, FHE.lt(used, MAX_CLAIMS));
        euint8 grade = _pick(m, cell);

        Move storage mv = _moves[matchId][seat][m.round];
        mv.made = true;
        mv.result = FHE.select(isClaim, FHE.asEuint8(SAMPLE_MARK), grade);
        mv.target = FHE.select(isClaim, cell, FHE.asEuint8(_sentinel(seat, m.round)));
        mv.claimGrade = FHE.select(isClaim, grade, FHE.asEuint8(0));
        euint8 newUsed = FHE.add(used, FHE.select(isClaim, FHE.asEuint8(1), FHE.asEuint8(0)));

        FHE.allowThis(mv.result);
        FHE.allow(mv.result, msg.sender);
        FHE.allowThis(mv.target);
        FHE.allow(mv.target, msg.sender);
        FHE.allowThis(mv.claimGrade);
        FHE.allowThis(newUsed);
        FHE.allow(newUsed, msg.sender);
        _claimsUsed[matchId][seat] = newUsed;

        m.movedThisRound |= bit;
        emit Moved(matchId, msg.sender, m.round);
        if (m.movedThisRound == _allSeats(m.playerCount)) _advance(matchId, m);
    }

    /// @notice If a round times out, anyone can close it. Players who didn't move pass.
    function closeRound(uint256 matchId) external {
        Match storage m = _get(matchId);
        if (m.phase != Phase.Playing) revert WrongPhase();
        if (block.timestamp < m.roundDeadline) revert RoundStillOpen();
        for (uint8 s = 0; s < m.playerCount; s++) {
            if (m.movedThisRound & (uint8(1) << s) == 0) {
                Move storage mv = _moves[matchId][s][m.round];
                mv.made = true;
                mv.target = FHE.asEuint8(_sentinel(s, m.round));
                mv.claimGrade = FHE.asEuint8(0);
                mv.result = FHE.asEuint8(0);
                FHE.allowThis(mv.target);
                FHE.allowThis(mv.claimGrade);
                FHE.allowThis(mv.result);
            }
        }
        _advance(matchId, m);
    }

    function _advance(uint256 matchId, Match storage m) private {
        m.movedThisRound = 0;
        if (m.round + 1 >= ROUNDS) {
            m.phase = Phase.Scoring;
        } else {
            m.round += 1;
            m.roundDeadline = uint64(block.timestamp) + ROUND_TIME;
        }
        emit RoundAdvanced(matchId, m.round);
    }

    // ───────────────────────────── scoring ─────────────────────────────

    /// @notice After the last round, anyone can score the match. Every claim is compared with
    /// every other claim under encryption; collisions bust. Then everything is made public.
    function finalize(uint256 matchId) external {
        Match storage m = _get(matchId);
        if (m.phase != Phase.Scoring) revert WrongPhase();
        uint8 n = m.playerCount * ROUNDS;

        euint8[16] memory targets;
        euint8[16] memory grades;
        ebool[16] memory busted;
        for (uint8 k = 0; k < n; k++) {
            Move storage mv = _moves[matchId][k / ROUNDS][k % ROUNDS];
            targets[k] = mv.target;
            grades[k] = mv.claimGrade;
            busted[k] = FHE.asEbool(false);
        }
        for (uint8 a = 0; a < n; a++) {
            for (uint8 b = a + 1; b < n; b++) {
                ebool same = FHE.eq(targets[a], targets[b]);
                busted[a] = FHE.or(busted[a], same);
                busted[b] = FHE.or(busted[b], same);
            }
        }
        for (uint8 s = 0; s < m.playerCount; s++) {
            euint8 score = FHE.asEuint8(0);
            for (uint8 r = 0; r < ROUNDS; r++) {
                uint8 k = s * ROUNDS + r;
                score = FHE.add(score, FHE.select(busted[k], FHE.asEuint8(0), grades[k]));
            }
            FHE.allowThis(score);
            FHE.makePubliclyDecryptable(score);
            _scores[matchId][s] = score;
            for (uint8 r = 0; r < ROUNDS; r++) {
                FHE.makePubliclyDecryptable(_moves[matchId][s][r].target);
            }
        }
        for (uint8 i = 0; i < CELLS; i++) FHE.makePubliclyDecryptable(m.cells[i]);
        m.phase = Phase.Done;
        emit MatchFinished(matchId);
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

    function _allSeats(uint8 count) private pure returns (uint8) {
        return uint8((uint16(1) << count) - 1);
    }

    /// @dev Unique per (seat, round) and >= 100, so non-claims never collide with anything.
    function _sentinel(uint8 seat, uint8 round) private pure returns (uint8) {
        return 100 + seat * ROUNDS + round;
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
            uint8 round,
            uint8 movedThisRound,
            uint64 roundDeadline,
            address[4] memory players
        )
    {
        Match storage m = _matches[matchId];
        return (m.host, m.phase, m.playerCount, m.round, m.movedThisRound, m.roundDeadline, m.players);
    }

    function getCells(uint256 matchId) external view returns (euint8[36] memory) {
        return _matches[matchId].cells;
    }

    /// @notice A seat's move handles for every round. `result` and `target` are readable by that
    /// player during the match; `target` becomes public after scoring.
    function getMoves(
        uint256 matchId,
        uint8 seat
    ) external view returns (bool[4] memory made, euint8[4] memory results, euint8[4] memory targets) {
        for (uint8 r = 0; r < ROUNDS; r++) {
            Move storage mv = _moves[matchId][seat][r];
            made[r] = mv.made;
            results[r] = mv.result;
            targets[r] = mv.target;
        }
    }

    function getClaimsUsed(uint256 matchId, uint8 seat) external view returns (euint8) {
        return _claimsUsed[matchId][seat];
    }

    function getScores(uint256 matchId) external view returns (euint8[4] memory scores) {
        for (uint8 s = 0; s < MAX_PLAYERS; s++) scores[s] = _scores[matchId][s];
    }

    function seatOf(uint256 matchId, address player) external view returns (uint8) {
        return _seatOf[matchId][player];
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Blindvein — a prospecting game on an encrypted goldfield
/// @notice Each field is a 6x6 grid of hidden gold grade, generated on-chain with
/// encrypted randomness. Nobody can read it: not players, not the deployer, not the
/// contract owner. Players drill up to 4 core samples (each result is readable only by the
/// player who drilled it), then stake one claim. Drill and claim positions are
/// submitted encrypted, so nobody can copy another player's claim. Unused drills earn a
/// bonus, so every sample is a trade-off between information and points.
/// After a field closes, the whole map becomes publicly decryptable so anyone can check
/// every score against the goldfield it was scored on.
contract Blindvein is ZamaEthereumConfig {
    uint8 public constant SIZE = 6; // 6x6 grid
    uint8 public constant CELLS = 36;
    uint8 public constant BLOCK = 2; // gold is correlated in 2x2 blocks
    uint8 public constant BLOCKS_PER_ROW = 3; // SIZE / BLOCK
    uint8 public constant MAX_DRILLS = 4;
    uint8 public constant SITE_MULTIPLIER = 10; // score = grade * 10 + unused drills * 6
    uint8 public constant DRILL_BONUS = 6;
    uint256 public constant DAY = 1 days;
    uint256 public constant SOLO_OFFSET = 1 << 128; // solo field ids live above this

    struct Field {
        bool exists;
        bool revealed;
        address solo; // zero for the shared daily field
        uint64 closesAt; // daily: end of the UTC day; solo: 0 (closes when the player stakes)
        euint8[36] cells; // gold grade 0..17
    }

    struct Play {
        uint8 drills;
        bool staked;
        euint8[4] drillResults; // readable only by the player
        euint8 site; // encrypted cell index the player claimed
        euint8 score; // public once staked
    }

    mapping(uint256 => Field) private _fields;
    mapping(uint256 => mapping(address => Play)) private _plays;
    mapping(uint256 => address[]) private _players;
    uint256 public soloCount;

    event FieldOpened(uint256 indexed fieldId, address indexed solo, uint64 closesAt);
    event Sampled(uint256 indexed fieldId, address indexed player, uint8 drillNumber);
    event Staked(uint256 indexed fieldId, address indexed player);
    event FieldRevealed(uint256 indexed fieldId);
    event SiteRevealed(uint256 indexed fieldId, address indexed player);

    error FieldMissing();
    error FieldClosed();
    error FieldStillOpen();
    error NotYourField();
    error AlreadyStaked();
    error NoDrillsLeft();
    error AlreadyOpen();
    error NotStaked();
    error NotRevealed();

    // ───────────────────────────── fields ─────────────────────────────

    /// @notice Id of today's shared field (UTC day number).
    function todayId() public view returns (uint256) {
        return block.timestamp / DAY;
    }

    /// @notice Opens today's shared field. Anyone can call it; the first prospector of the day does.
    function openDaily() external returns (uint256 fieldId) {
        fieldId = todayId();
        if (_fields[fieldId].exists) revert AlreadyOpen();
        uint64 closesAt = uint64((fieldId + 1) * DAY);
        _generate(fieldId, address(0), closesAt);
    }

    /// @notice Opens a private practice field for the caller. It closes and reveals as soon
    /// as the caller stakes, so a full round can be played and verified in minutes.
    function openSolo() external returns (uint256 fieldId) {
        soloCount += 1;
        fieldId = SOLO_OFFSET + soloCount;
        _generate(fieldId, msg.sender, 0);
    }

    function _generate(uint256 fieldId, address solo, uint64 closesAt) private {
        Field storage f = _fields[fieldId];
        f.exists = true;
        f.solo = solo;
        f.closesAt = closesAt;

        // One hidden ore richness per 2x2 block (0..7), plus per-cell variation (0..3).
        // grade = 2 * block + noise  ->  0..17. Drilling a cell tells you about its block.
        euint8[9] memory blocks;
        for (uint8 b = 0; b < 9; b++) {
            blocks[b] = FHE.mul(FHE.randEuint8(8), uint8(2));
        }
        for (uint8 i = 0; i < CELLS; i++) {
            uint8 r = i / SIZE;
            uint8 c = i % SIZE;
            uint8 b = (r / BLOCK) * BLOCKS_PER_ROW + (c / BLOCK);
            euint8 cell = FHE.add(blocks[b], FHE.randEuint8(4));
            FHE.allowThis(cell);
            f.cells[i] = cell;
        }
        emit FieldOpened(fieldId, solo, closesAt);
    }

    function _openField(uint256 fieldId) private view returns (Field storage f) {
        f = _fields[fieldId];
        if (!f.exists) revert FieldMissing();
        if (f.revealed) revert FieldClosed();
        if (f.solo != address(0)) {
            if (f.solo != msg.sender) revert NotYourField();
        } else if (block.timestamp >= f.closesAt) {
            revert FieldClosed();
        }
    }

    /// @dev Picks cells[idx] without learning idx. Out-of-range idx yields 0.
    function _pick(Field storage f, euint8 idx) private returns (euint8 acc) {
        acc = FHE.asEuint8(0);
        for (uint8 i = 0; i < CELLS; i++) {
            acc = FHE.select(FHE.eq(idx, i), f.cells[i], acc);
        }
    }

    // ───────────────────────────── play ─────────────────────────────

    /// @notice Take a core sample at an encrypted cell index. Only you can read the result.
    function drill(uint256 fieldId, externalEuint8 encIndex, bytes calldata proof) external {
        Field storage f = _openField(fieldId);
        Play storage p = _plays[fieldId][msg.sender];
        if (p.staked) revert AlreadyStaked();
        if (p.drills >= MAX_DRILLS) revert NoDrillsLeft();
        if (p.drills == 0) _players[fieldId].push(msg.sender);

        euint8 idx = FHE.fromExternal(encIndex, proof);
        euint8 result = _pick(f, idx);
        FHE.allowThis(result);
        FHE.allow(result, msg.sender);
        p.drillResults[p.drills] = result;
        p.drills += 1;
        emit Sampled(fieldId, msg.sender, p.drills);
    }

    /// @notice Stake your claim on an encrypted cell index. Your score becomes public; your claim does not
    /// (until the field closes and anyone can reveal it).
    function stake(uint256 fieldId, externalEuint8 encIndex, bytes calldata proof) external {
        Field storage f = _openField(fieldId);
        Play storage p = _plays[fieldId][msg.sender];
        if (p.staked) revert AlreadyStaked();
        if (p.drills == 0) _players[fieldId].push(msg.sender);

        euint8 idx = FHE.fromExternal(encIndex, proof);
        euint8 grade = _pick(f, idx);
        uint8 bonus = (MAX_DRILLS - p.drills) * DRILL_BONUS;
        euint8 score = FHE.add(FHE.mul(grade, SITE_MULTIPLIER), bonus);

        FHE.allowThis(idx);
        FHE.allow(idx, msg.sender);
        FHE.allowThis(score);
        FHE.makePubliclyDecryptable(score);
        p.site = idx;
        p.score = score;
        p.staked = true;
        emit Staked(fieldId, msg.sender);

        // A practice field ends the moment its only player stakes.
        if (f.solo != address(0)) _reveal(fieldId, f);
    }

    // ───────────────────────────── reveal ─────────────────────────────

    /// @notice After a daily field closes, anyone can make its full map public.
    function revealField(uint256 fieldId) external {
        Field storage f = _fields[fieldId];
        if (!f.exists) revert FieldMissing();
        if (f.revealed) revert FieldClosed();
        if (f.solo != address(0) || block.timestamp < f.closesAt) revert FieldStillOpen();
        _reveal(fieldId, f);
    }

    function _reveal(uint256 fieldId, Field storage f) private {
        f.revealed = true;
        for (uint8 i = 0; i < CELLS; i++) {
            FHE.makePubliclyDecryptable(f.cells[i]);
        }
        emit FieldRevealed(fieldId);
    }

    /// @notice After the map is public, anyone can reveal where a player staked,
    /// so their score can be checked against the map.
    function revealSite(uint256 fieldId, address player) external {
        if (!_fields[fieldId].revealed) revert NotRevealed();
        Play storage p = _plays[fieldId][player];
        if (!p.staked) revert NotStaked();
        FHE.makePubliclyDecryptable(p.site);
        emit SiteRevealed(fieldId, player);
    }

    // ───────────────────────────── views ─────────────────────────────

    function getField(
        uint256 fieldId
    ) external view returns (bool exists, bool revealed, address solo, uint64 closesAt, uint256 playerCount) {
        Field storage f = _fields[fieldId];
        return (f.exists, f.revealed, f.solo, f.closesAt, _players[fieldId].length);
    }

    /// @notice Encrypted cell handles. Decryptable by anyone only after the field is revealed.
    function getCells(uint256 fieldId) external view returns (euint8[36] memory) {
        return _fields[fieldId].cells;
    }

    function getPlay(
        uint256 fieldId,
        address player
    ) external view returns (uint8 drills, bool staked, euint8[4] memory drillResults, euint8 site, euint8 score) {
        Play storage p = _plays[fieldId][player];
        return (p.drills, p.staked, p.drillResults, p.site, p.score);
    }

    function getPlayers(uint256 fieldId) external view returns (address[] memory) {
        return _players[fieldId];
    }
}

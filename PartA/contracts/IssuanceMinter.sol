// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.17;

import "@erc3643org/erc-3643/contracts/token/Token.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

contract IssuanceMinter is Ownable {
    error IssuanceIdConflict(bytes32 issuanceId);
    error IssuanceAlreadyMinted(bytes32 issuanceId);

    Token private immutable _token;

    mapping(bytes32 => bool) public minted;
    mapping(bytes32 => bytes32) private _payloadHash;

    event IssuanceMinted(bytes32 indexed issuanceId, address indexed to, uint256 amount);

    constructor(Token token_) {
        require(address(token_) != address(0), "zero token");
        _token = token_;
    }

    function mint(bytes32 issuanceId, address to, uint256 amount)
        external
        onlyOwner
        returns (bool didMint)
    {
        require(issuanceId != bytes32(0), "zero issuance id");
        require(to != address(0), "zero recipient");
        require(amount > 0, "zero amount");

        bytes32 payloadHash = keccak256(abi.encode(to, amount));
        if (minted[issuanceId]) {
            if (_payloadHash[issuanceId] != payloadHash) {
                revert IssuanceIdConflict(issuanceId);
            }
            revert IssuanceAlreadyMinted(issuanceId);
        }

        minted[issuanceId] = true;
        _payloadHash[issuanceId] = payloadHash;
        emit IssuanceMinted(issuanceId, to, amount);
        _token.mint(to, amount);
        return true;
    }
}

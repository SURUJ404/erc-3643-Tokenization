// SPDX-License-Identifier: GPL-3.0
pragma solidity 0.8.17;

import "@erc3643org/erc-3643/contracts/compliance/modular/IModularCompliance.sol";
import "@erc3643org/erc-3643/contracts/compliance/modular/modules/IModule.sol";
import "@erc3643org/erc-3643/contracts/token/IToken.sol";

/**
 * @title TransferAuthorizationModule
 * @notice ERC-3643 compliance module that gates holder-initiated transfers on a
 *         one-time, expiring, revocable authorisation issued by a backend signer.
 *
 * The module is intentionally implemented directly against T-REX's `IModule`.
 * `ModularCompliance.canTransfer` is a view function (STATICCALL), so the module
 * cannot consume the authorisation during `moduleCheck`. Consumption happens in
 * `moduleTransferAction`, which T-REX calls after the balance update. The whole
 * transaction is atomic: if the action reverts, the transfer and the state
 * change roll back together.
 *
 * Agent operations (forced transfer / recovery) call `transferred` without calling
 * `canTransfer`. `IssuanceController` brackets those calls
 * with `beginAgentOp` / `endAgentOp`; the module then skips authorisation
 * consumption and leaves all authorisation state untouched.
 */
contract TransferAuthorizationModule is IModule {
    struct Authorisation {
        address token;
        address from;
        address to;
        uint256 amount;
        uint256 expiry;
        bool used;
        bool revoked;
        uint256 epoch;
    }

    /// @notice Backend permitted to issue and revoke authorisations.
    address public immutable backend;

    /// @notice Token agent allowed to bracket agent-only operations.
    address public controller;

    /// @notice True while the controller is executing a forced transfer / recovery.
    bool public agentOperationActive;

    /// @notice Per-token revocation epoch. Bumping it invalidates every authorisation
    ///         issued for that token in O(1), without enumerating authorisations.
    mapping(address => uint256) public tokenEpoch;

    mapping(address => bool) private _complianceBound;
    mapping(bytes32 => Authorisation) private _authorisations;
    /// @dev keccak256(token, from, to, amount) => active authorisation id
    mapping(bytes32 => bytes32) private _activeId;

    event ControllerSet(address indexed controller);
    event AuthorisationIssued(
        bytes32 indexed id,
        address indexed token,
        address indexed from,
        address to,
        uint256 amount,
        uint256 expiry,
        uint256 epoch
    );
    event AuthorisationConsumed(
        bytes32 indexed id, address indexed token, address indexed from, address to, uint256 amount
    );
    event AuthorisationRevoked(bytes32 indexed id);
    event TokenAuthorisationsRevoked(address indexed token, uint256 newEpoch);
    event AgentOperationStarted(address indexed controller);
    event AgentOperationEnded(address indexed controller);

    modifier onlyBackend() {
        require(msg.sender == backend, "not backend");
        _;
    }

    modifier onlyController() {
        require(controller != address(0) && msg.sender == controller, "not controller");
        _;
    }

    constructor(address _backend) {
        require(_backend != address(0), "zero backend");
        backend = _backend;
    }

    /// @notice One-time wiring of the token agent that may bracket agent operations.
    function setController(address _controller) external onlyBackend {
        require(_controller != address(0), "zero controller");
        require(controller == address(0), "controller already set");
        controller = _controller;
        emit ControllerSet(_controller);
    }

    /// @notice Issues a one-time authorisation. The id is chosen by the backend and is
    ///         globally unique for the lifetime of the module.
    function issue(
        bytes32 id,
        address token,
        address from,
        address to,
        uint256 amount,
        uint256 expiry
    ) external onlyBackend {
        require(id != bytes32(0), "zero id");
        require(token != address(0), "zero token");
        require(from != address(0), "zero from");
        require(to != address(0), "zero to");
        require(amount > 0, "zero amount");
        require(expiry > block.timestamp, "expiry in past");
        require(_authorisations[id].token == address(0), "id exists");

        bytes32 key = _key(token, from, to, amount);
        bytes32 current = _activeId[key];
        // Only one live authorisation may exist for a given tuple. Expired, revoked
        // and used authorisations do not block a replacement.
        if (current != bytes32(0)) {
            require(!_isValid(current), "active authorisation exists");
        }

        _activeId[key] = id;
        _authorisations[id] = Authorisation({
            token: token,
            from: from,
            to: to,
            amount: amount,
            expiry: expiry,
            used: false,
            revoked: false,
            epoch: tokenEpoch[token]
        });

        emit AuthorisationIssued(id, token, from, to, amount, expiry, tokenEpoch[token]);
    }

    /// @notice Revokes a single authorisation. Used or already-revoked ids revert.
    function revoke(bytes32 id) external onlyBackend {
        Authorisation storage authorisation = _authorisations[id];
        require(authorisation.token != address(0), "unknown authorisation");
        require(!authorisation.used, "already used");
        require(!authorisation.revoked, "already revoked");

        authorisation.revoked = true;
        bytes32 key =
            _key(authorisation.token, authorisation.from, authorisation.to, authorisation.amount);
        if (_activeId[key] == id) {
            delete _activeId[key];
        }
        emit AuthorisationRevoked(id);
    }

    /// @notice Invalidates every outstanding authorisation for `token` in O(1).
    function revokeAll(address token) external onlyBackend {
        require(token != address(0), "zero token");
        uint256 newEpoch = ++tokenEpoch[token];
        emit TokenAuthorisationsRevoked(token, newEpoch);
    }

    /// @notice Called by the controller immediately before an agent-only token action.
    function beginAgentOp() external onlyController {
        require(!agentOperationActive, "agent op active");
        agentOperationActive = true;
        emit AgentOperationStarted(msg.sender);
    }

    /// @notice Called by the controller immediately after an agent-only token action.
    function endAgentOp() external onlyController {
        require(agentOperationActive, "agent op inactive");
        agentOperationActive = false;
        emit AgentOperationEnded(msg.sender);
    }

    // -------------------------------------------------------------------------
    // IModule
    // -------------------------------------------------------------------------

    function bindCompliance(address compliance) external override {
        require(compliance != address(0), "zero compliance");
        require(msg.sender == compliance, "only compliance");
        require(!_complianceBound[compliance], "compliance already bound");
        _complianceBound[compliance] = true;
        emit ComplianceBound(compliance);
    }

    function unbindCompliance(address compliance) external override {
        require(_complianceBound[compliance], "compliance not bound");
        require(msg.sender == compliance, "only compliance");
        _complianceBound[compliance] = false;
        emit ComplianceUnbound(compliance);
    }

    function isComplianceBound(address compliance) external view override returns (bool) {
        return _complianceBound[compliance];
    }

    function canComplianceBind(address) external pure override returns (bool) {
        return true;
    }

    function isPlugAndPlay() external pure override returns (bool) {
        return true;
    }

    function name() external pure override returns (string memory) {
        return "TransferAuthorizationModule";
    }

    function moduleCheck(address from, address to, uint256 value, address compliance)
        external
        view
        override
        returns (bool)
    {
        // Only the compliance itself may query the module, and only while bound.
        if (msg.sender != compliance || !_complianceBound[compliance]) {
            return false;
        }
        // Mint: T-REX calls canTransfer(address(0), to, amount) from Token.mint.
        // Minting is an agent operation and never requires a holder authorisation.
        if (from == address(0)) {
            return true;
        }
        if (to == address(0) || value == 0) {
            return false;
        }

        address token = IModularCompliance(compliance).getTokenBound();
        if (token == address(0)) {
            return false;
        }
        return _isValid(_activeId[_key(token, from, to, value)]);
    }

    function moduleTransferAction(address from, address to, uint256 value) external override {
        require(_complianceBound[msg.sender], "compliance not bound");

        // Forced transfer / recovery: an agent operation, not a holder transfer.
        // The controller brackets the call, so authorisation state is untouched.
        if (agentOperationActive) {
            return;
        }

        address token = IModularCompliance(msg.sender).getTokenBound();
        require(token != address(0), "token not bound");
        // Reject a self-bound fake compliance: the token itself must point back to
        // the caller. Otherwise anyone could consume a live authorisation without
        // moving tokens.
        require(address(IToken(token).compliance()) == msg.sender, "not token compliance");

        bytes32 key = _key(token, from, to, value);
        bytes32 id = _activeId[key];
        require(id != bytes32(0), "authorisation required");
        require(_isValid(id), "authorisation not valid");

        _authorisations[id].used = true;
        delete _activeId[key];

        emit AuthorisationConsumed(id, token, from, to, value);
    }

    /// @dev Mint is always an agent operation; no module state to update.
    function moduleMintAction(address, uint256) external view override {
        require(_complianceBound[msg.sender], "compliance not bound");
    }

    /// @dev Burn is always an agent operation; no module state to update.
    function moduleBurnAction(address, uint256) external view override {
        require(_complianceBound[msg.sender], "compliance not bound");
    }

    // -------------------------------------------------------------------------
    // Views
    // -------------------------------------------------------------------------

    function getAuthorisation(bytes32 id)
        external
        view
        returns (
            address token,
            address from,
            address to,
            uint256 amount,
            uint256 expiry,
            bool used,
            bool revoked,
            uint256 epoch
        )
    {
        Authorisation storage authorisation = _authorisations[id];
        return (
            authorisation.token,
            authorisation.from,
            authorisation.to,
            authorisation.amount,
            authorisation.expiry,
            authorisation.used,
            authorisation.revoked,
            authorisation.epoch
        );
    }

    function activeAuthorisationId(address token, address from, address to, uint256 amount)
        external
        view
        returns (bytes32)
    {
        return _activeId[_key(token, from, to, amount)];
    }

    function isAuthorisationValid(bytes32 id) public view returns (bool) {
        return _isValid(id);
    }

    function _isValid(bytes32 id) internal view returns (bool) {
        Authorisation storage authorisation = _authorisations[id];
        return authorisation.token != address(0) && !authorisation.used && !authorisation.revoked
            && block.timestamp < authorisation.expiry
            && authorisation.epoch == tokenEpoch[authorisation.token];
    }

    function _key(address token, address from, address to, uint256 amount)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(token, from, to, amount));
    }
}

alter table public.work_agreements
    add column if not exists client_payment_reference text not null default '',
    add column if not exists worker_payment_confirmed_at bigint,
    add column if not exists fee_status text not null default 'not_due'
        check (fee_status in ('not_due', 'due', 'paid', 'waived')),
    add column if not exists fee_wave_checkout_id text,
    add column if not exists fee_wave_launch_url text,
    add column if not exists fee_paid_at bigint;

drop function if exists public.reserve_gamskills_withdrawal(bigint, text, bigint, bigint);

create or replace function public.release_gamskills_agreement(
    p_agreement_id bigint,
    p_expected_status text,
    p_now bigint
) returns table(worker_id bigint, commission_gmd bigint, worker_credit_gmd bigint)
language plpgsql
security invoker
set search_path = public
as $$
declare
    agreement_amount bigint;
    agreement_worker bigint;
    payment_reference text;
    payment_confirmed_at bigint;
    fee bigint;
begin
    select a.amount_gmd, a.worker_id, a.client_payment_reference,
           a.worker_payment_confirmed_at
      into agreement_amount, agreement_worker, payment_reference, payment_confirmed_at
    from public.work_agreements a
    where a.id = p_agreement_id and a.status = p_expected_status
    for update;
    if agreement_amount is null then
        raise exception 'Agreement cannot be completed';
    end if;
    if coalesce(payment_reference, '') = '' or payment_confirmed_at is null then
        raise exception 'Worker must confirm direct payment before approval';
    end if;

    fee := floor(agreement_amount * 0.10);
    update public.work_agreements
    set status = 'released',
        commission_gmd = fee,
        worker_credit_gmd = 0,
        fee_status = case when fee > 0 then 'due' else 'not_due' end,
        updated_at = p_now
    where id = p_agreement_id and status = p_expected_status;

    update public.contact_requests
    set status = 'closed'
    where id = (
        select request_id from public.work_agreements where id = p_agreement_id
    );

    return query select agreement_worker, fee, 0::bigint;
end;
$$;

revoke all on function public.release_gamskills_agreement(bigint, text, bigint)
    from public, anon, authenticated;
grant execute on function public.release_gamskills_agreement(bigint, text, bigint)
    to service_role;

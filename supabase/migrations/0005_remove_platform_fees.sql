update public.work_agreements
set commission_gmd = case when fee_status = 'paid' then commission_gmd else 0 end,
    fee_status = case when fee_status = 'due' then 'waived' else fee_status end,
    fee_wave_checkout_id = null,
    fee_wave_launch_url = null;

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
    agreement_worker bigint;
    payment_reference text;
    payment_confirmed_at bigint;
begin
    select a.worker_id, a.client_payment_reference, a.worker_payment_confirmed_at
      into agreement_worker, payment_reference, payment_confirmed_at
    from public.work_agreements a
    where a.id = p_agreement_id and a.status = p_expected_status
    for update;
    if agreement_worker is null then
        raise exception 'Agreement cannot be completed';
    end if;
    if coalesce(payment_reference, '') = '' or payment_confirmed_at is null then
        raise exception 'Worker must confirm direct payment before approval';
    end if;

    update public.work_agreements as agreement
    set status = 'released',
        commission_gmd = case
            when agreement.fee_status = 'paid' then agreement.commission_gmd else 0
        end,
        worker_credit_gmd = 0,
        fee_status = case
            when agreement.fee_status = 'paid' then 'paid' else 'not_due'
        end,
        fee_wave_checkout_id = null,
        fee_wave_launch_url = null,
        updated_at = p_now
    where agreement.id = p_agreement_id and agreement.status = p_expected_status;

    update public.contact_requests
    set status = 'closed'
    where id = (
        select request_id from public.work_agreements where id = p_agreement_id
    );

    return query select agreement_worker, 0::bigint, 0::bigint;
end;
$$;

revoke all on function public.release_gamskills_agreement(bigint, text, bigint)
    from public, anon, authenticated;
grant execute on function public.release_gamskills_agreement(bigint, text, bigint)
    to service_role;
